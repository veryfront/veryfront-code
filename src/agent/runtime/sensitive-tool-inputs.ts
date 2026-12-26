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
const now = Date.now;

/** Text no JSON parser accepts, in place of arguments that cannot be read and so cannot be masked. */
const UNREADABLE_INPUT = "{";
/** While arguments are held back, the stream shows at most this often that they still arrive. */
const PROGRESS_INTERVAL_MS = 1_000;
/** Shorter values are common in ordinary text, so removing them from an error would garble it. */
const MIN_SCRUBBED_LENGTH = 4;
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
  /** The call's error without its sensitive values: a validator or a service may quote them. */
  scrubError(toolCallId: string, error: unknown): unknown;
}

/** Create the store for one model step. `sensitiveArgumentsOf` returns the marks of a tool, by name. */
export function createSensitiveToolInputs(
  sensitiveArgumentsOf: (toolName: string) => readonly string[],
): SensitiveToolInputs {
  const exact = createPrivateMap<string, { names: readonly string[]; input: JsonRecord }>();

  const maskCall = (toolCallId: string, toolName: string, input: JsonRecord): JsonRecord => {
    const names = sensitiveArgumentsOf(toolName);
    if (names.length === 0) return input;
    exact.set(toolCallId, { names, input });
    return maskSensitiveArguments(input, names);
  };

  /** Masks complete arguments, given as an object or as JSON text. */
  const maskInput = (toolCallId: string | undefined, toolName: string, input: unknown): unknown => {
    const names = sensitiveArgumentsOf(toolName);
    if (names.length === 0 || input === undefined || input === null) return input;
    if (typeof input === "string" && isPlaceholder(input)) return input;
    const record = typeof input === "string" ? parseInput(input) : input;
    if (!isRecord(record)) return UNREADABLE_INPUT;
    const masked = toolCallId === undefined
      ? maskSensitiveArguments(record, names)
      : maskCall(toolCallId, toolName, record);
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

  /** Masks one stream part. Returns the parts to emit in its place. */
  const maskPart = (part: unknown, held: Map<string, HeldInput>): unknown[] => {
    if (!isRecord(part)) return [part];
    const callId = text(part.toolCallId) ?? text(part.id);
    switch (part.type) {
      case "tool-input-start": {
        const names = sensitiveArgumentsOf(text(part.toolName) ?? "");
        if (callId !== undefined && names.length > 0) {
          held.set(callId, { names, buffer: "", opened: false, shownAt: 0 });
        }
        return [part];
      }
      case "tool-input-delta": {
        const input = callId === undefined ? undefined : held.get(callId);
        if (!input) return [part];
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
      }
      case "tool-input-end": {
        const input = callId === undefined ? undefined : held.get(callId);
        if (!input) return [part];
        held.delete(callId!);
        if (!input.opened) {
          return input.buffer === ""
            ? [part]
            : [{ type: "tool-input-delta", id: part.id, delta: input.buffer }, part];
        }
        const parsed = parseInput(input.buffer);
        if (parsed === undefined) return [part];
        const masked = privateJsonStringify(maskSensitiveArguments(parsed, input.names))!;
        // The exact arguments are kept in case no `tool-call` part repeats them.
        exact.set(callId!, { names: input.names, input: parsed });
        return [
          { type: "tool-input-delta", id: part.id, delta: privateTextSlice(masked, 1) },
          part,
        ];
      }
      case "tool-input-available":
      case "tool-call":
      case "tool-result":
      case "tool-error": {
        const toolName = text(part.toolName) ?? "";
        if (!objectHasOwn(part, "input") || sensitiveArgumentsOf(toolName).length === 0) {
          return [part];
        }
        // A result repeats its call's arguments; only the call itself is run with them.
        const runs = part.type === "tool-call" || part.type === "tool-input-available";
        return [{ ...part, input: maskInput(runs ? callId : undefined, toolName, part.input) }];
      }
      case "finish":
        return part.providerMetadata === undefined
          ? [part]
          : [{ ...part, providerMetadata: maskMetadata(part.providerMetadata) }];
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
            const held = createPrivateMap<string, HeldInput>();
            for await (const part of getPrivateAsyncIterator(result.fullStream)) {
              const parts = maskPart(part, held);
              for (let index = 0; index < parts.length; index++) yield parts[index];
            }
          })(),
        };
      },
    }),
    maskResult: (result) => ({
      ...result,
      ...(result.toolCalls === undefined ? {} : {
        toolCalls: mapPrivateArray(result.toolCalls, (call) => ({
          ...call,
          input: maskInput(call.toolCallId, call.toolName, call.input),
        })),
      }),
      ...(result.providerMetadata === undefined ? {} : {
        providerMetadata: maskMetadata(result.providerMetadata) as JsonRecord,
      }),
    }),
    exactInput(toolCallId, toolName, input) {
      const names = sensitiveArgumentsOf(toolName);
      if (names.length === 0) return input;
      const known = exact.get(toolCallId)?.input;
      return replaceSensitiveArguments(input, names, (name) => {
        const value = known !== undefined && objectHasOwn(known, name) ? known[name] : undefined;
        if (value === undefined || value === MASKED_ARGUMENT) {
          throw INVALID_ARGUMENT.create({
            detail:
              `Tool "${toolName}" did not run: "${name}" is a sensitive argument, and the call has only its placeholder. Ask for the value again.`,
          });
        }
        return value;
      });
    },
    scrubError(toolCallId, error) {
      const call = exact.get(toolCallId);
      if (!call) return error;
      const scrub = (message: string): string => {
        let scrubbed = message;
        for (let index = 0; index < call.names.length; index++) {
          const name = call.names[index]!;
          const value = objectHasOwn(call.input, name) ? call.input[name] : undefined;
          if (value === undefined || value === null) continue;
          const shown = typeof value === "string" ? value : privateJsonStringify(value) ?? "";
          if (shown.length < MIN_SCRUBBED_LENGTH) continue;
          scrubbed = joinPrivateArray(privateTextSplit(scrubbed, shown), MASKED_ARGUMENT);
        }
        return scrubbed;
      };
      if (typeof error === "string") return scrub(error);
      if (!(error instanceof NativeError)) return error;
      // In place, so the error keeps its identity: the runtime recognizes some failures by it.
      const keys = objectGetOwnPropertyNames(error);
      for (let index = 0; index < keys.length; index++) {
        const descriptor = objectGetOwnPropertyDescriptor(error, keys[index]!);
        if (!descriptor || typeof descriptor.value !== "string") continue;
        const scrubbed = scrub(descriptor.value);
        if (scrubbed === descriptor.value) continue;
        try {
          objectDefineProperty(error, keys[index]!, { ...descriptor, value: scrubbed });
        } catch {
          return new NativeError(scrub(error.message));
        }
      }
      return error;
    },
  };
}
