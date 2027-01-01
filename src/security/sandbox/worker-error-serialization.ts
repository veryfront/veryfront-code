import { isProxy } from "#veryfront/platform/compat/primordials/proxy.ts";
import {
  detachThrowableForBoundary,
  isNativeErrorWithoutHooks,
  sanitizeDiagnosticText,
  snapshotErrorForBoundary,
} from "#veryfront/errors/safe-diagnostics.ts";
import type { SerializedError } from "./worker-types.ts";
import { matches } from "./worker-request-validation.ts";
import { LOWERCASE_SHA256_PATTERN } from "./worker-request-fields.ts";

// Capture primordials before any project module is imported.
const apply = Reflect.apply;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getPrototypeOf = Object.getPrototypeOf;
const NativeError = Error;
const NativeTypeError = TypeError;
const nativeTypeErrorPrototype = NativeTypeError.prototype;
const nativeErrorStackGetter = getOwnPropertyDescriptor(new NativeError(), "stack")?.get;
const stringIndexOf = String.prototype.indexOf;
const stringSlice = String.prototype.slice;
const regexpExec = RegExp.prototype.exec;
const regexpReplace = RegExp.prototype[Symbol.replace];
const defineProperty = Object.defineProperty;
const DATA_JAVASCRIPT_URL_PATTERN =
  /data:(?:text|application)\/javascript(?:;[a-zA-Z0-9=+._-]+)*,[^ \t\r\n]*/g;
const DATA_JAVASCRIPT_URL_PRESENCE_PATTERN =
  /data:(?:text|application)\/javascript(?:;[a-zA-Z0-9=+._-]+)*,/;
const STACK_LOCATION_PATTERN = /:(\d+):(\d+)\)?$/;
const SANITIZED_DATA_MODULE_LABEL_PATTERN = /vf-api:(?:[0-9a-f]{64}|unknown)(?::\d+:\d+)?/;

function dataModuleStackLabel(
  match: string,
  fallbackDigest: string | undefined,
): string {
  const digestMarker = "sha256=";
  const markerIndex = apply(stringIndexOf, match, [digestMarker]) as number;
  const digestStart = markerIndex < 0 ? -1 : markerIndex + digestMarker.length;
  const digest = digestStart < 0
    ? "unknown"
    : apply(stringSlice, match, [digestStart, digestStart + 64]) as string;
  let safeDigest: string;
  if (matches(LOWERCASE_SHA256_PATTERN, digest)) safeDigest = digest;
  else if (fallbackDigest !== undefined && matches(LOWERCASE_SHA256_PATTERN, fallbackDigest)) {
    safeDigest = fallbackDigest;
  } else safeDigest = "unknown";

  const location = apply(regexpExec, STACK_LOCATION_PATTERN, [
    match,
  ]) as RegExpExecArray | null;
  return location ? `vf-api:${safeDigest}:${location[1]}:${location[2]}` : `vf-api:${safeDigest}`;
}

/**
 * Remove encoded project source from data-module stack frames before any
 * boundary logger or response can observe it.
 */
export function sanitizeWorkerDataModuleStack(
  stack: string,
  fallbackDigest?: string,
): string {
  if (!matches(DATA_JAVASCRIPT_URL_PRESENCE_PATTERN, stack)) return stack;

  const replaced = apply(regexpReplace, DATA_JAVASCRIPT_URL_PATTERN, [
    stack,
    (match: string) => dataModuleStackLabel(match, fallbackDigest),
  ]) as string;
  const firstNewline = apply(stringIndexOf, replaced, ["\n"]) as number;
  const firstLine = firstNewline < 0
    ? replaced
    : apply(stringSlice, replaced, [0, firstNewline]) as string;
  const label = apply(regexpExec, SANITIZED_DATA_MODULE_LABEL_PATTERN, [
    replaced,
  ]) as RegExpExecArray | null;
  if (
    !label ||
    (apply(stringIndexOf, firstLine, [label[0]]) as number) >= 0
  ) {
    return firstLine;
  }
  return `${firstLine}\n    at ${label[0]}`;
}

export function readNativeErrorStack(error: unknown): string | undefined {
  if (!isNativeErrorWithoutHooks(error)) return undefined;
  const descriptor = getOwnPropertyDescriptor(error, "stack");
  if (
    descriptor &&
    "value" in descriptor &&
    typeof descriptor.value === "string"
  ) {
    return descriptor.value;
  }
  if (
    descriptor?.get === nativeErrorStackGetter &&
    nativeErrorStackGetter
  ) {
    const stack = apply(nativeErrorStackGetter, error, []);
    return typeof stack === "string" ? stack : undefined;
  }
  return undefined;
}

export function serializeError(
  error: unknown,
  dataModuleDigest?: string,
): SerializedError {
  const sourceWasError = isNativeErrorWithoutHooks(error);
  const sourceWasNativeTypeError = sourceWasError &&
    error !== null &&
    typeof error === "object" &&
    !isProxy(error) &&
    getPrototypeOf(error) === nativeTypeErrorPrototype;
  const detached = detachThrowableForBoundary(error);
  if (sourceWasError) {
    try {
      const stack = readNativeErrorStack(error);
      if (typeof stack === "string") {
        defineProperty(detached, "stack", {
          configurable: true,
          value: sanitizeWorkerDataModuleStack(stack, dataModuleDigest),
          writable: true,
        });
      }
    } catch {
      // The detached boundary snapshot remains safe when a stack is unreadable.
    }
  }
  const snapshot = snapshotErrorForBoundary(detached);
  const message = snapshot.slug === "unknown-error"
    ? snapshot.detail ?? snapshot.message
    : snapshot.message;
  const sanitizeDataDiagnostic = (value: string): string =>
    sanitizeWorkerDataModuleStack(value, dataModuleDigest);
  const sanitizeOptionalDataDiagnostic = (
    value: string | undefined,
  ): string | undefined => value === undefined ? undefined : sanitizeDataDiagnostic(value);

  return {
    message: sanitizeDataDiagnostic(sanitizeDiagnosticText(message)),
    name: sanitizeDataDiagnostic(
      sanitizeDiagnosticText(
        sourceWasNativeTypeError ? "TypeError" : detached.name,
      ),
    ),
    stack: sourceWasError && snapshot.stack !== undefined
      ? sanitizeWorkerDataModuleStack(snapshot.stack, dataModuleDigest)
      : undefined,
    problem: {
      slug: snapshot.slug,
      category: snapshot.category,
      status: snapshot.status,
      title: sanitizeDataDiagnostic(snapshot.title),
      suggestion: sanitizeOptionalDataDiagnostic(snapshot.suggestion),
      detail: sanitizeOptionalDataDiagnostic(snapshot.detail),
      cause: typeof snapshot.cause === "string"
        ? sanitizeDataDiagnostic(snapshot.cause)
        : undefined,
      instance: sanitizeOptionalDataDiagnostic(snapshot.instance),
    },
  };
}
