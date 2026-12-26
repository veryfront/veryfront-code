/**
 * Sensitive arguments: the ones a tool names in `sensitiveArguments`.
 *
 * Only the tool's own code and the people who may approve a call read their values. The runtime
 * replaces them with {@link MASKED_ARGUMENT} as soon as the model's output arrives, so the chat
 * stream, the message history and later model calls never hold them.
 */
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { slicePrivateArray } from "#veryfront/security/private-array.ts";
import { summaryArgumentNames } from "./approval-summary.ts";

/** What stands in for a sensitive value. Hosts that restore a parked call match this exact text. */
export const MASKED_ARGUMENT = "[hidden: sensitive argument]";

/** The most arguments one tool may mark. */
export const MAX_SENSITIVE_ARGUMENTS = 64;
const MAX_NAME_LENGTH = 200;

const isArray = Array.isArray;
const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

function declaredProperties(schema: unknown): object | undefined {
  if (schema === null || typeof schema !== "object" || !objectHasOwn(schema, "properties")) {
    return undefined;
  }
  const properties = (schema as { properties?: unknown }).properties;
  return properties !== null && typeof properties === "object" && !isArray(properties)
    ? properties
    : undefined;
}

function includesName(names: readonly string[], name: string): boolean {
  for (let index = 0; index < names.length; index++) {
    if (names[index] === name) return true;
  }
  return false;
}

/** The summary is the request's title, which everyone reads. */
function refuseShownInSummary(summary: string, names: readonly string[], toolId: string): void {
  const shown = summaryArgumentNames(summary);
  for (let index = 0; index < shown.length; index++) {
    if (!includesName(names, shown[index]!)) continue;
    throw INVALID_ARGUMENT.create({
      detail: `Tool "${toolId}" approval.summary shows "{${
        shown[index]
      }}", which sensitiveArguments hides`,
    });
  }
}

/**
 * @internal Validate and freeze a tool's `sensitiveArguments`. A name the input schema does not
 * declare is refused: a typo would leave the value it was meant to hide in plain sight. An empty
 * list reads as unset.
 */
export function snapshotSensitiveArguments(
  value: unknown,
  toolId: string,
  inputSchemaJson?: unknown,
  approvalSummary?: string,
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const invalid = (detail: string) =>
    INVALID_ARGUMENT.create({ detail: `Tool "${toolId}" sensitiveArguments ${detail}` });
  if (!isArray(value)) throw invalid("must be a list of argument names");
  const entries = slicePrivateArray(value as readonly unknown[]);
  if (entries.length > MAX_SENSITIVE_ARGUMENTS) {
    throw invalid(`may name at most ${MAX_SENSITIVE_ARGUMENTS} arguments`);
  }
  const properties = declaredProperties(inputSchemaJson);
  const names: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const name = entries[index];
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_NAME_LENGTH) {
      throw invalid("must be a list of argument names");
    }
    if (properties && !objectHasOwn(properties, name)) {
      throw invalid(`names "${name}", which is not an argument of the tool`);
    }
    if (!includesName(names, name)) names[names.length] = name;
  }
  if (names.length === 0) return undefined;
  if (approvalSummary !== undefined) refuseShownInSummary(approvalSummary, names, toolId);
  return objectFreeze(names);
}

/** @internal A definition's own `sensitiveArguments`, validated. A malformed list throws, never reads as none. */
export function readSensitiveArguments(
  definition: { readonly sensitiveArguments?: unknown },
  toolId: string,
): readonly string[] | undefined {
  const descriptor = objectGetOwnPropertyDescriptor(definition, "sensitiveArguments");
  if (!descriptor) return undefined;
  if (!objectHasOwn(descriptor, "value")) {
    throw INVALID_ARGUMENT.create({
      detail: `Tool "${toolId}" sensitiveArguments must be a list of argument names`,
    });
  }
  return snapshotSensitiveArguments(descriptor.value, toolId);
}

/** @internal Whether an approval summary would print one of the arguments `names` hides. */
export function summaryShowsSensitiveArgument(
  summary: string | undefined,
  names: readonly string[] | undefined,
): boolean {
  if (summary === undefined || names === undefined) return false;
  const shown = summaryArgumentNames(summary);
  for (let index = 0; index < shown.length; index++) {
    if (includesName(names, shown[index]!)) return true;
  }
  return false;
}

/** @internal The marked arguments this call has, or undefined when it has none. */
export function sensitiveArgumentsOf(
  names: readonly string[] | undefined,
  input: Record<string, unknown>,
): readonly string[] | undefined {
  if (names === undefined) return undefined;
  const present: string[] = [];
  for (let index = 0; index < names.length; index++) {
    if (objectHasOwn(input, names[index]!)) present[present.length] = names[index]!;
  }
  return present.length > 0 ? objectFreeze(present) : undefined;
}

/** @internal A copy of `input` whose arguments in `names` hold what `valueOf` returns for them. */
export function replaceSensitiveArguments(
  input: Record<string, unknown>,
  names: readonly string[],
  valueOf: (name: string) => unknown,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  const keys = objectKeys(input);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    objectDefineProperty(copy, key, {
      value: includesName(names, key) ? valueOf(key) : input[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/** @internal A copy of a call's arguments with the marked values replaced by {@link MASKED_ARGUMENT}. */
export function maskSensitiveArguments(
  input: Record<string, unknown>,
  names: readonly string[],
): Record<string, unknown> {
  return replaceSensitiveArguments(input, names, () => MASKED_ARGUMENT);
}
