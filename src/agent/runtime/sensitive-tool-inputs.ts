/**
 * Hides the arguments a tool marks as sensitive (`sensitiveArguments`) in one model step.
 *
 * Values are replaced where the model's output enters the runtime, so the chat stream, the message
 * history, recovery snapshots and later model calls hold only the mask. The exact values stay in
 * this object, in memory, until the call runs.
 *
 * @module
 */
import {
  MASKED_ARGUMENT,
  maskSensitiveArguments,
  replaceSensitiveArguments,
} from "#veryfront/tool/sensitive-arguments.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { privateTextSlice, privateTextSplit } from "#veryfront/security/private-text.ts";
import {
  joinPrivateArray,
  mapPrivateArray,
  somePrivateArray,
} from "#veryfront/security/private-array.ts";
import { getPrivateAsyncIterator } from "#veryfront/security/private-iterator.ts";
import {
  mergeToolInputDelta,
  stripLeadingEmptyObjectPlaceholder,
} from "../streaming/tool-input.ts";
import type { RuntimeStreamSource } from "./chat-stream-handler.ts";
import type { RuntimeGenerateTextResult } from "./runtime-tool-types.ts";

const isArray = Array.isArray;
const objectDefineProperty = Object.defineProperty;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const objectGetOwnPropertyNames = Object.getOwnPropertyNames;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const NativeError = Error;
const NativeString = String;
const now = Date.now;

/** Text no JSON parser accepts, in place of arguments that cannot be read and so cannot be masked. */
const UNREADABLE_INPUT = "{";
/** While arguments are held back, the stream shows at most this often that they still arrive. */
const PROGRESS_INTERVAL_MS = 1_000;
/** Errors nest their causes a few levels deep, and a sensitive object its values. */
const MAX_SCRUB_DEPTH = 8;
/** Provider history nests raw content a few levels deep; anything deeper is not a tool call. */
const MAX_METADATA_DEPTH = 32;
/** The names provider history gives a tool call's arguments. */
function isRawInputKey(key: string): boolean {
  return key === "input" || key === "args" || key === "arguments";
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !isArray(value);
}

function parseInput(text: string): JsonRecord | undefined {
  try {
    const parsed: unknown = privateJsonParse(stripLeadingEmptyObjectPlaceholder(text));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Whether streamed argument text is still nothing but an empty-object placeholder. */
function isPlaceholder(text: string): boolean {
  const stripped = stripLeadingEmptyObjectPlaceholder(text);
  return stripped === "" || stripped === "{}";
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Arguments of one call that are held back while they stream. */
interface HeldInput {
  names: readonly string[];
  buffer: string;
  opened: boolean;
  shownAt: number;
}

/** The calls whose arguments are streaming. */
interface StreamingInputs {
  /** Calls of tools with sensitive arguments. */
  held: Map<string, HeldInput>;
  /** The text of the other calls: the call itself may still name a tool that has some. */
  passed: Map<string, string[]>;
}

/** The exact arguments of one call. */
interface ExactInput {
  names: readonly string[];
  input: JsonRecord;
  /** The arguments as everyone else sees them, to tell calls apart that share an id. */
  shown: string;
  /** From a whole model result, where each entry is a call of its own. */
  whole: boolean;
}

/** Adds a text, longest first: a value inside another one then never leaves the rest of it in place. */
function addShownValue(into: string[], value: string): void {
  let index = into.length;
  while (index > 0 && into[index - 1]!.length < value.length) {
    into[index] = into[index - 1]!;
    index--;
  }
  into[index] = value;
}

/** Every text that would show a sensitive value: each string and number in it, plain and escaped. */
function collectShownValues(value: unknown, into: string[], depth = 0): void {
  if (typeof value === "string" || typeof value === "number") {
    const plain = `${value}`;
    if (plain === "") return;
    addShownValue(into, plain);
    const quoted = privateJsonStringify(plain)!;
    const escaped = privateTextSlice(quoted, 1, quoted.length - 1);
    if (escaped !== plain) addShownValue(into, escaped);
    return;
  }
  if (value === null || typeof value !== "object" || depth > MAX_SCRUB_DEPTH) return;
  const keys = objectKeys(value);
  for (let index = 0; index < keys.length; index++) {
    collectShownValues((value as JsonRecord)[keys[index]!], into, depth + 1);
  }
}

function isWordCharacter(character: string | undefined): boolean {
  return character !== undefined && character !== "" && /[\p{L}\p{N}]/u.test(character);
}

/** Splits text at a value. A single character only counts where it stands alone. */
function splitAtValue(message: string, value: string): string[] {
  const pieces = privateTextSplit(message, value);
  if (value.length > 1 || pieces.length === 1) return pieces;
  const kept: string[] = [pieces[0]!];
  for (let index = 1; index < pieces.length; index++) {
    const before = kept[kept.length - 1]!;
    const after = pieces[index]!;
    if (isWordCharacter(before[before.length - 1]) || isWordCharacter(after[0])) {
      kept[kept.length - 1] = before + value + after;
    } else kept[kept.length] = after;
  }
  return kept;
}

/** Replaces every shown value in a message, longest first, never inside a mask it already wrote. */
function scrubText(message: string, values: readonly string[]): string {
  let pieces = [message];
  for (let index = 0; index < values.length; index++) {
    const next: string[] = [];
    for (let piece = 0; piece < pieces.length; piece++) {
      const split = splitAtValue(pieces[piece]!, values[index]!);
      for (let part = 0; part < split.length; part++) next[next.length] = split[part]!;
    }
    pieces = next;
  }
  return joinPrivateArray(pieces, MASKED_ARGUMENT);
}

/** The text a value shows once it is turned into one, or nothing when that fails. */
function shownText(read: () => unknown): string | undefined {
  try {
    return text(read());
  } catch {
    return undefined;
  }
}

/** A thrown value that is no error is shown as text: the value itself, unless that text has to change. */
function scrubShownAsText(thrown: unknown, values: readonly string[]): unknown {
  const shown = shownText(() => NativeString(thrown));
  if (shown === undefined) return thrown;
  const scrubbed = scrubText(shown, values);
  return scrubbed === shown ? thrown : scrubbed;
}

/** Scrubs the texts, causes and collected errors an object holds itself. False when one can't change. */
function scrubOwnTexts(error: JsonRecord, values: readonly string[], depth: number): boolean {
  const keys = objectGetOwnPropertyNames(error);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const descriptor = objectGetOwnPropertyDescriptor(error, key);
    if (!descriptor || !objectHasOwn(descriptor, "value")) continue;
    const nested = key === "cause" || key === "errors" || isArray(error);
    if (typeof descriptor.value !== "string" && !nested) continue;
    const scrubbed = scrubThrown(descriptor.value, values, depth + 1);
    if (scrubbed === descriptor.value) continue;
    if (!redefine(error, key, { ...descriptor, value: scrubbed })) return false;
  }
  return true;
}

function redefine(target: JsonRecord, key: string, descriptor: PropertyDescriptor): boolean {
  try {
    objectDefineProperty(target, key, descriptor);
    return true;
  } catch {
    return false;
  }
}

/** The texts of an error that a getter may give, its own or its class's, as `DOMException` does. */
const COMPUTED_ERROR_TEXTS = ["message", "stack"] as const;

/** Replaces the texts an error computes. False when one can't change. */
function scrubComputedTexts(error: JsonRecord, values: readonly string[]): boolean {
  for (let index = 0; index < COMPUTED_ERROR_TEXTS.length; index++) {
    const key = COMPUTED_ERROR_TEXTS[index]!;
    const shown = shownText(() => error[key]);
    if (shown === undefined) continue;
    const value = scrubText(shown, values);
    if (value === shown) continue;
    if (!redefine(error, key, { value, enumerable: false, writable: true, configurable: true })) {
      return false;
    }
  }
  return true;
}

/**
 * Scrubs what a thrown value shows: an error's texts, its causes and the errors it collects. In
 * place, so it keeps its identity: the runtime recognizes some failures by it. Other objects on it
 * belong to someone else.
 */
function scrubThrown(error: unknown, values: readonly string[], depth = 0): unknown {
  if (typeof error === "string") return scrubText(error, values);
  if (error === null || error === undefined) return error;
  if (typeof error !== "object") return scrubShownAsText(error, values);
  if (depth > MAX_SCRUB_DEPTH) return error;
  const thrown = error as JsonRecord;
  if (!scrubOwnTexts(thrown, values, depth) || !scrubComputedTexts(thrown, values)) {
    const message = shownText(() => thrown.message);
    return new NativeError(
      message === undefined ? "The tool failed" : scrubText(message, values),
    );
  }
  return error instanceof NativeError ? error : scrubShownAsText(error, values);
}

export interface SensitiveToolInputs {
  /** The model's stream with every sensitive value masked. */
  maskStream(source: RuntimeStreamSource): RuntimeStreamSource;
  /** A model result with every sensitive value masked. */
  maskResult(result: RuntimeGenerateTextResult): RuntimeGenerateTextResult;
  /** A call's arguments with every sensitive value masked; keeps the exact ones for {@link exactInput}. */
  maskCall(toolCallId: string, toolName: string, input: JsonRecord): JsonRecord;
  /**
   * The arguments the call runs with. Throws when a sensitive value is not known, or is itself the
   * mask: the model repeated the placeholder it saw, or the call was restored without its values.
   */
  exactInput(toolCallId: string, toolName: string, input: JsonRecord): JsonRecord;
  /** What the call threw, without its sensitive values: a validator or a service may quote them. */
  scrubError(toolCallId: string, error: unknown): unknown;
}

/**
 * Create the store for one model step. The first callback returns a tool's sensitive argument names.
 * The optional second callback resolves a proxy target: an empty list means no sensitive fields,
 * and undefined means unknown, so the entire proxy input stays masked.
 */
export function createSensitiveToolInputs(
  declaredSensitiveArgumentsOf: (toolName: string) => readonly string[],
  targetSensitiveArgumentsOf?: (targetName: string) => readonly string[] | undefined,
): SensitiveToolInputs {
  const exact = createPrivateMap<string, ExactInput[]>();

  // Identity distinguishes proxy envelopes from ordinary tools with an argument named input.
  const proxyArguments = ["input"];
  const sensitiveArgumentsOf = (name: string): readonly string[] =>
    targetSensitiveArgumentsOf && name === "veryfront__tool_call"
      ? proxyArguments
      : declaredSensitiveArgumentsOf(name);

  const targetNames = (input: JsonRecord): readonly string[] | undefined => {
    if (
      !objectHasOwn(input, "name") || typeof input.name !== "string" ||
      !objectHasOwn(input, "input") || !isRecord(input.input)
    ) return undefined;
    try {
      return targetSensitiveArgumentsOf?.(input.name);
    } catch {
      return undefined;
    }
  };

  const maskArguments = (input: JsonRecord, names: readonly string[]): JsonRecord => {
    const nested = names === proxyArguments ? targetNames(input) : undefined;
    if (nested === undefined) return maskSensitiveArguments(input, names);
    return replaceSensitiveArguments(
      input,
      proxyArguments,
      () => maskSensitiveArguments(input.input as JsonRecord, nested),
    );
  };

  /** Keeps a call's exact arguments and returns the masked ones. */
  const remember = (
    toolCallId: string,
    names: readonly string[],
    input: JsonRecord,
    whole = false,
  ): JsonRecord => {
    const masked = maskArguments(input, names);
    const entries = exact.get(toolCallId) ?? [];
    entries[entries.length] = { names, input, shown: privateJsonStringify(masked)!, whole };
    exact.set(toolCallId, entries);
    return masked;
  };

  /**
   * The exact arguments behind a masked call. A stream may give one call's arguments twice, and the
   * last ones count. Calls of a whole result that share an id are told apart by their other
   * arguments; when those are the same too, nothing says which value belongs to which call.
   */
  const recall = (
    toolCallId: string,
    names: readonly string[],
    input: JsonRecord,
  ): JsonRecord | undefined => {
    const entries = exact.get(toolCallId);
    if (!entries) return undefined;
    if (entries.length === 1) return entries[0]!.input;
    const shown = privateJsonStringify(maskArguments(input, names));
    let found: ExactInput | undefined;
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]!;
      if (entry.shown !== shown) continue;
      if (!found) found = entry;
      else if (
        entry.whole && privateJsonStringify(entry.input) !== privateJsonStringify(found.input)
      ) return undefined;
    }
    if (found) return found.input;
    const last = entries[entries.length - 1]!;
    return last.whole ? undefined : last.input;
  };

  const maskCall = (toolCallId: string, toolName: string, input: JsonRecord): JsonRecord => {
    const names = sensitiveArgumentsOf(toolName);
    return names.length === 0 ? input : remember(toolCallId, names, input);
  };

  /** Masks complete arguments, given as an object or as JSON text. */
  const maskInput = (
    toolCallId: string | undefined,
    toolName: string,
    input: unknown,
    whole = false,
  ): unknown => {
    const names = sensitiveArgumentsOf(toolName);
    if (names.length === 0 || input === undefined || input === null) return input;
    if (typeof input === "string" && isPlaceholder(input)) return input;
    const record = typeof input === "string" ? parseInput(input) : input;
    if (!isRecord(record)) return UNREADABLE_INPUT;
    // An empty object is a placeholder as well: the arguments that streamed before it count.
    if (objectKeys(record).length === 0) return input;
    const masked = toolCallId === undefined
      ? maskArguments(record, names)
      : remember(toolCallId, names, record, whole);
    return typeof input === "string" ? privateJsonStringify(masked) : masked;
  };

  /**
   * Masks the raw tool calls a provider keeps for replay. They are found by the tool's name beside
   * its arguments, whatever the provider calls the block around them.
   */
  const maskMetadata = (value: unknown, depth = 0): unknown => {
    if (value === null || typeof value !== "object" || depth > MAX_METADATA_DEPTH) return value;
    if (isArray(value)) {
      const entries = mapPrivateArray(value, (entry) => maskMetadata(entry, depth + 1));
      return somePrivateArray(entries, (entry, index) => entry !== value[index]) ? entries : value;
    }
    const record = value as JsonRecord;
    const name = objectHasOwn(record, "name") ? text(record.name) : undefined;
    const marked = name !== undefined && sensitiveArgumentsOf(name).length > 0;
    let changed = false;
    const copy: JsonRecord = {};
    const keys = objectKeys(record);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!;
      const masked = marked && isRawInputKey(key)
        ? maskInput(undefined, name!, record[key])
        : maskMetadata(record[key], depth + 1);
      changed ||= masked !== record[key];
      objectDefineProperty(copy, key, {
        value: masked,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return changed ? copy : record;
  };

  /** The rest of a held call's text once its arguments are known: the masked ones, or nothing. */
  const releaseHeld = (callId: string, held: HeldInput, given?: JsonRecord): unknown[] => {
    const input = given ?? parseInput(held.buffer);
    if (!held.opened || input === undefined) return [];
    const masked = given ? maskArguments(given, held.names) : remember(callId, held.names, input);
    // The client already has the opening brace.
    const delta = privateTextSlice(privateJsonStringify(masked)!, 1);
    return [{ type: "tool-input-delta", id: callId, delta }];
  };

  /** Releases the calls whose stream ended with no end of their own; cut off ones stay unread. */
  const releaseAll = ({ held }: StreamingInputs): unknown[] => {
    const parts: unknown[] = [];
    for (const [callId, input] of held) {
      const released = releaseHeld(callId, input);
      for (let index = 0; index < released.length; index++) parts[parts.length] = released[index];
    }
    held.clear();
    return parts;
  };

  /** Masks a complete call, and whatever text of it streamed before. */
  const maskStreamedCall = (part: JsonRecord, streaming: StreamingInputs): unknown[] => {
    const toolName = text(part.toolName) ?? "";
    const callId = text(part.toolCallId) ?? text(part.id);
    const names = sensitiveArgumentsOf(toolName);
    if (names.length === 0 || callId === undefined) return [part];
    const input = maskInput(callId, toolName, part.input);
    const complete = typeof input === "string" ? parseInput(input) : input;
    const given = isRecord(complete) && objectKeys(complete).length > 0 ? complete : undefined;
    const call = objectHasOwn(part, "input") ? { ...part, input } : part;
    const held = streaming.held.get(callId);
    if (held) {
      streaming.held.delete(callId);
      const parts = releaseHeld(callId, held, given);
      parts[parts.length] = call;
      return parts;
    }
    const passed = streaming.passed.get(callId);
    if (!passed) return [call];
    // The text streamed under the name of a tool that hides nothing. Starting the call again under
    // its own name makes the runtime drop that text before anyone sees it.
    streaming.passed.delete(callId);
    let buffer = "";
    for (let index = 0; index < passed.length; index++) {
      buffer = mergeToolInputDelta(buffer, passed[index]!);
    }
    const streamed = given ? undefined : parseInput(buffer);
    const masked = given ?? (streamed && remember(callId, names, streamed));
    const start = {
      type: "tool-input-start",
      id: callId,
      toolName,
      ...(part.providerExecuted === undefined ? {} : { providerExecuted: part.providerExecuted }),
      ...(part.dynamic === undefined ? {} : { dynamic: part.dynamic }),
    };
    const delta = masked ? privateJsonStringify(masked)! : UNREADABLE_INPUT;
    return [start, { type: "tool-input-delta", id: callId, delta }, call];
  };

  const startCall = (part: JsonRecord, callId: string, { held, passed }: StreamingInputs): void => {
    const names = sensitiveArgumentsOf(text(part.toolName) ?? "");
    held.delete(callId);
    passed.delete(callId);
    if (names.length > 0) held.set(callId, { names, buffer: "", opened: false, shownAt: 0 });
    else passed.set(callId, []);
  };

  const holdDelta = (part: JsonRecord, input: HeldInput): unknown[] => {
    input.buffer = mergeToolInputDelta(input.buffer, text(part.delta) ?? "");
    if (isPlaceholder(input.buffer)) return [];
    // An open brace and then spaces: the client sees that arguments arrive, and the text it
    // collects is valid JSON once the masked arguments follow.
    const at = now();
    if (input.opened && at - input.shownAt < PROGRESS_INTERVAL_MS) return [];
    const delta = input.opened ? " " : "{";
    input.opened = true;
    input.shownAt = at;
    return [{ ...part, delta }];
  };

  const maskDelta = (
    part: JsonRecord,
    callId: string,
    { held, passed }: StreamingInputs,
  ): unknown[] => {
    const input = held.get(callId);
    if (input) return holdDelta(part, input);
    const texts = passed.get(callId);
    if (texts) texts[texts.length] = text(part.delta) ?? "";
    return [part];
  };

  const endCall = (
    part: JsonRecord,
    callId: string,
    { held, passed }: StreamingInputs,
  ): unknown[] => {
    passed.delete(callId);
    const input = held.get(callId);
    if (!input) return [part];
    held.delete(callId);
    const parts = input.opened || input.buffer === ""
      ? releaseHeld(callId, input)
      : [{ type: "tool-input-delta", id: callId, delta: input.buffer }];
    parts[parts.length] = part;
    return parts;
  };

  /** A result repeats its call's arguments; only the call itself is run with them. */
  const maskRepeatedInput = (part: JsonRecord): JsonRecord => {
    if (!objectHasOwn(part, "input")) return part;
    const input = maskInput(undefined, text(part.toolName) ?? "", part.input);
    return input === part.input ? part : { ...part, input };
  };

  const finishStream = (part: JsonRecord, streaming: StreamingInputs): unknown[] => {
    const parts = releaseAll(streaming);
    parts[parts.length] = part.providerMetadata === undefined
      ? part
      : { ...part, providerMetadata: maskMetadata(part.providerMetadata) };
    return parts;
  };

  /** Masks one stream part. Returns the parts to emit in its place. */
  const maskPart = (part: unknown, streaming: StreamingInputs): unknown[] => {
    if (!isRecord(part)) return [part];
    const callId = text(part.toolCallId) ?? text(part.id);
    switch (part.type) {
      case "tool-input-start":
        if (callId !== undefined) startCall(part, callId, streaming);
        return [part];
      case "tool-input-delta":
        return callId === undefined ? [part] : maskDelta(part, callId, streaming);
      case "tool-input-end":
        return callId === undefined ? [part] : endCall(part, callId, streaming);
      case "tool-input-available":
      case "tool-call":
        return maskStreamedCall(part, streaming);
      case "tool-result":
      case "tool-error":
        return [maskRepeatedInput(part)];
      case "finish":
        return finishStream(part, streaming);
      default:
        return [part];
    }
  };

  return {
    maskCall,
    maskStream: (source) => ({
      open(signal) {
        const result = source.open(signal);
        return {
          ...result,
          fullStream: (async function* () {
            const streaming: StreamingInputs = {
              held: createPrivateMap<string, HeldInput>(),
              passed: createPrivateMap<string, string[]>(),
            };
            for await (const part of getPrivateAsyncIterator(result.fullStream)) {
              const parts = maskPart(part, streaming);
              for (let index = 0; index < parts.length; index++) yield parts[index];
            }
            const rest = releaseAll(streaming);
            for (let index = 0; index < rest.length; index++) yield rest[index];
          })(),
        };
      },
    }),
    maskResult: (result) => ({
      ...result,
      ...(result.toolCalls === undefined ? {} : {
        toolCalls: mapPrivateArray(result.toolCalls, (call) => ({
          ...call,
          input: maskInput(call.toolCallId, call.toolName, call.input, true),
        })),
      }),
      ...(result.providerMetadata === undefined ? {} : {
        providerMetadata: maskMetadata(result.providerMetadata) as JsonRecord,
      }),
    }),
    exactInput(toolCallId, toolName, input) {
      const names = sensitiveArgumentsOf(toolName);
      if (names.length === 0) return input;
      const known = recall(toolCallId, names, input);
      const restore = (
        given: JsonRecord,
        original: JsonRecord | undefined,
        marked: readonly string[],
      ) =>
        replaceSensitiveArguments(given, marked, (name) => {
          const value = original !== undefined && objectHasOwn(original, name)
            ? original[name]
            : undefined;
          if (value === undefined || value === MASKED_ARGUMENT) {
            throw INVALID_ARGUMENT.create({
              detail:
                `Tool "${toolName}" did not run: "${name}" is a sensitive argument, and the call has only its placeholder. Ask for the value again.`,
            });
          }
          return value;
        });
      const nested = names === proxyArguments ? targetNames(input) : undefined;
      if (nested !== undefined) {
        return replaceSensitiveArguments(input, proxyArguments, () =>
          restore(
            input.input as JsonRecord,
            known && isRecord(known.input) ? known.input : undefined,
            nested,
          ));
      }
      return restore(input, known, names);
    },
    scrubError(toolCallId, error) {
      const entries = exact.get(toolCallId);
      if (!entries) return error;
      const values: string[] = [];
      for (let index = 0; index < entries.length; index++) {
        const { names, input } = entries[index]!;
        const nested = names === proxyArguments ? targetNames(input) : undefined;
        const marked = nested ?? names;
        const argumentsRecord = nested === undefined ? input : input.input as JsonRecord;
        for (let name = 0; name < marked.length; name++) {
          if (objectHasOwn(argumentsRecord, marked[name]!)) {
            collectShownValues(argumentsRecord[marked[name]!], values);
          }
        }
      }
      return values.length === 0 ? error : scrubThrown(error, values);
    },
  };
}
