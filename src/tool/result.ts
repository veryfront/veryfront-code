import { isProxyWithoutHooks } from "#veryfront/platform/compat/error-introspection.ts";

const ArrayIsArray = Array.isArray;
const JSONParse = JSON.parse;
const JSONStringify = JSON.stringify;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectPrototypeHasOwnProperty = Object.prototype.hasOwnProperty;
const ReflectApply = Reflect.apply;
const StringPrototypeEndsWith = String.prototype.endsWith;
const StringPrototypeStartsWith = String.prototype.startsWith;
const StringPrototypeTrim = String.prototype.trim;

const PROVIDER_TOOL_RESULT_ERROR_TYPE_SUFFIX = "_tool_result_error";

/**
 * Sentinel returned when an untrusted tool-result property cannot be
 * established as an own data property without invoking a property accessor.
 */
export const UNREADABLE_TOOL_RESULT_PROPERTY = Symbol(
  "veryfront.tool-result.unreadable-property",
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Read an own data property without invoking an accessor.
 *
 * Missing properties return `undefined`. Accessor-backed properties and
 * descriptor failures return {@link UNREADABLE_TOOL_RESULT_PROPERTY}, so
 * security-sensitive callers can distinguish absence from an unsafe value.
 */
export function readToolResultOwnDataProperty(
  value: unknown,
  key: PropertyKey,
): unknown | typeof UNREADABLE_TOOL_RESULT_PROPERTY {
  if (!isRecord(value)) {
    return undefined;
  }
  if (isProxyWithoutHooks(value)) {
    return UNREADABLE_TOOL_RESULT_PROPERTY;
  }

  try {
    const descriptor = ReflectApply(ObjectGetOwnPropertyDescriptor, undefined, [
      value,
      key,
    ]) as PropertyDescriptor | undefined;
    if (!descriptor) {
      return undefined;
    }
    if (
      !ReflectApply(ObjectPrototypeHasOwnProperty, descriptor, [
        "value",
      ])
    ) {
      return UNREADABLE_TOOL_RESULT_PROPERTY;
    }
    return descriptor.value;
  } catch {
    return UNREADABLE_TOOL_RESULT_PROPERTY;
  }
}

function isNonArrayRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }

  try {
    return !ArrayIsArray(value);
  } catch {
    return false;
  }
}

function hasNonBlankString(value: unknown): value is string {
  return typeof value === "string" &&
    (ReflectApply(StringPrototypeTrim, value, []) as string).length > 0;
}

/** Check whether tool execution error marker is present. */
export function hasToolExecutionErrorMarker(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }

  const error = readToolResultOwnDataProperty(value, "error");
  if (error === UNREADABLE_TOOL_RESULT_PROPERTY || typeof error === "string") {
    return true;
  }

  const isError = readToolResultOwnDataProperty(value, "isError");
  return isError === UNREADABLE_TOOL_RESULT_PROPERTY || isError === true;
}

function hasIntegrationAuthenticationActionError(value: unknown): value is Record<string, unknown> {
  if (!isNonArrayRecord(value)) {
    return false;
  }

  const error = readToolResultOwnDataProperty(value, "error");
  return error === "authentication_required" || error === "reconnect_required";
}

/** Check whether a tool result contains a complete deferred OAuth action. */
export function isIntegrationAuthenticationActionResult(value: unknown): boolean {
  if (!hasIntegrationAuthenticationActionError(value)) {
    return false;
  }

  const integration = readToolResultOwnDataProperty(value, "integration");
  const connectUrl = readToolResultOwnDataProperty(value, "connectUrl");
  return hasNonBlankString(integration) && hasNonBlankString(connectUrl);
}

function getMcpToolErrorMessage(result: unknown): string | undefined {
  if (!isNonArrayRecord(result)) {
    return undefined;
  }

  const error = readToolResultOwnDataProperty(result, "error");
  if (
    error === UNREADABLE_TOOL_RESULT_PROPERTY ||
    typeof error !== "string" ||
    error.length === 0
  ) {
    return undefined;
  }

  const message = readToolResultOwnDataProperty(result, "message");
  if (hasNonBlankString(message)) {
    return message;
  }

  return error;
}

/** Read the `type` of a provider error payload such as `web_search_tool_result_error`. */
function getProviderToolResultErrorType(result: unknown): string | undefined {
  const type = readToolResultOwnDataProperty(result, "type");
  if (
    typeof type !== "string" ||
    !(ReflectApply(StringPrototypeEndsWith, type, [
      PROVIDER_TOOL_RESULT_ERROR_TYPE_SUFFIX,
    ]) as boolean)
  ) {
    return undefined;
  }
  return type;
}

/** The provider `error_code`, or the payload type when the provider sent no code. */
function getProviderToolResultErrorMessage(result: unknown): string | undefined {
  if (!isNonArrayRecord(result)) {
    return undefined;
  }

  const type = getProviderToolResultErrorType(result);
  if (type === undefined) {
    return undefined;
  }

  const errorCode = readToolResultOwnDataProperty(result, "error_code");
  return hasNonBlankString(errorCode) ? errorCode : type;
}

/**
 * Return the displayable error for a failed tool result.
 *
 * A provider error payload, e.g. `{ type: "web_fetch_tool_result_error", error_code }`,
 * yields its `error_code`. An explicit error marker on the same result wins.
 */
export function getToolResultError(result: unknown): string | undefined {
  if (isIntegrationAuthenticationActionResult(result)) {
    return undefined;
  }

  if (!hasToolExecutionErrorMarker(result)) {
    return getProviderToolResultErrorMessage(result);
  }

  if (hasIntegrationAuthenticationActionError(result)) {
    const message = readToolResultOwnDataProperty(result, "message");
    if (hasNonBlankString(message)) {
      return message;
    }
    return "Integration authentication response is incomplete";
  }

  const mcpToolErrorMessage = getMcpToolErrorMessage(result);
  if (mcpToolErrorMessage !== undefined) {
    return mcpToolErrorMessage;
  }

  const error = readToolResultOwnDataProperty(result, "error");
  if (typeof error === "string") {
    return error.length > 0 ? error : JSONStringify(error);
  }

  const message = readToolResultOwnDataProperty(result, "message");
  if (hasNonBlankString(message)) {
    return message;
  }

  return "Tool execution failed";
}

/**
 * Check whether a tool result object reports a failure: it, or its `output`,
 * has a string `error` or `isError: true`. A request to connect an
 * integration account also counts. Results serialized as JSON strings are not
 * parsed, and provider-specific error payloads are not recognized.
 */
export function isErroredToolExecutionResult(result: unknown): boolean {
  if (hasToolExecutionErrorMarker(result)) {
    return true;
  }

  if (!isRecord(result)) {
    return false;
  }

  const output = readToolResultOwnDataProperty(result, "output");
  return output === UNREADABLE_TOOL_RESULT_PROPERTY ||
    hasToolExecutionErrorMarker(output);
}

/** Parse a tool output serialized as a JSON object, or return it unchanged. */
function parseSerializedToolOutput(output: unknown): unknown {
  if (typeof output !== "string") {
    return output;
  }

  const trimmed = ReflectApply(StringPrototypeTrim, output, []) as string;
  if (!ReflectApply(StringPrototypeStartsWith, trimmed, ["{"])) {
    return output;
  }

  try {
    return JSONParse(trimmed);
  } catch {
    return output;
  }
}

/**
 * A provider error payload, e.g. `{ type: "web_search_tool_result_error", error_code }`,
 * as an object or serialized as a JSON string.
 */
export function isProviderToolResultError(output: unknown): boolean {
  return getProviderToolResultErrorType(parseSerializedToolOutput(output)) !== undefined;
}

/**
 * Whether a tool output is a failure, for the explicit `isError` on a tool result.
 *
 * The API never overrules an explicit flag, so this covers everything its own
 * heuristic catches: provider error payloads and outputs serialized as JSON strings,
 * as well as the error markers {@link getToolResultError} reads.
 */
export function isToolResultErrorOutput(output: unknown): boolean {
  const value = parseSerializedToolOutput(output);
  return getToolResultError(value) !== undefined || isProviderToolResultError(value);
}
