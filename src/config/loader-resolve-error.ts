import {
  IntrinsicJSON,
  IntrinsicSet,
  JSONStringify,
  ObjectGetOwnPropertyDescriptor,
  ReflectApply,
  setAdd,
  setHas,
  StringPrototypeIncludes,
  StringPrototypeReplaceAll,
} from "./loader-intrinsics.ts";

type ConfigCodeLiteral = string | number | boolean | null;

export function configCodeLiteral(value: ConfigCodeLiteral): string {
  let serialized = ReflectApply(JSONStringify, IntrinsicJSON, [value]) as string;
  serialized = ReflectApply(StringPrototypeReplaceAll, serialized, ["<", "\\u003c"]) as string;
  serialized = ReflectApply(StringPrototypeReplaceAll, serialized, [">", "\\u003e"]) as string;
  serialized = ReflectApply(StringPrototypeReplaceAll, serialized, ["/", "\\u002f"]) as string;
  serialized = ReflectApply(StringPrototypeReplaceAll, serialized, ["\u2028", "\\u2028"]) as string;
  return ReflectApply(StringPrototypeReplaceAll, serialized, ["\u2029", "\\u2029"]) as string;
}

interface DeferredConfigResolveError {
  readonly constructorName: "Error" | "TypeError" | "RangeError" | "SyntaxError";
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly cause?: DeferredConfigResolveError | string | number | boolean | null;
}

export function ownStringProperty(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const descriptor = ReflectApply(ObjectGetOwnPropertyDescriptor, Object, [value, key]) as
    | PropertyDescriptor
    | undefined;
  return descriptor && "value" in descriptor && typeof descriptor.value === "string"
    ? descriptor.value
    : undefined;
}

function configResolveErrorConstructorName(
  error: unknown,
): DeferredConfigResolveError["constructorName"] {
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  return "Error";
}

function configResolveErrorName(
  error: unknown,
  errorObject: unknown,
  constructorName: DeferredConfigResolveError["constructorName"],
): string {
  if (error instanceof Error && error.name) return error.name;
  if (errorObject) return ownStringProperty(errorObject, "name") ?? constructorName;
  return constructorName;
}

function configResolveErrorMessage(error: unknown, errorObject: unknown): string {
  if (error instanceof Error) return error.message;
  if (errorObject) {
    return ownStringProperty(errorObject, "message") ??
      "Config import.meta.resolve could not resolve the requested module";
  }
  return "Config import.meta.resolve could not resolve the requested module";
}

function serializeConfigResolveError(
  error: unknown,
  seen = new IntrinsicSet<object>(),
): DeferredConfigResolveError {
  const errorObject = typeof error === "object" && error !== null ? error : undefined;
  const constructorName = configResolveErrorConstructorName(error);
  const name = configResolveErrorName(error, errorObject, constructorName);
  const message = configResolveErrorMessage(error, errorObject);
  const code = errorObject ? ownStringProperty(errorObject, "code") : undefined;
  let cause: DeferredConfigResolveError | string | number | boolean | null | undefined;

  if (errorObject && !setHas(seen, errorObject)) {
    setAdd(seen, errorObject);
    const descriptor = ReflectApply(ObjectGetOwnPropertyDescriptor, Object, [
      errorObject,
      "cause",
    ]) as PropertyDescriptor | undefined;
    if (descriptor && "value" in descriptor) {
      const value = descriptor.value;
      if (typeof value === "object" && value !== null) {
        cause = serializeConfigResolveError(value, seen);
      } else if (
        value === null || typeof value === "string" || typeof value === "number" ||
        typeof value === "boolean"
      ) {
        cause = value;
      }
    }
  }

  return {
    constructorName,
    name,
    message,
    ...(code ? { code } : {}),
    ...(cause !== undefined ? { cause } : {}),
  };
}

/** @internal Test-only seam for deferred config resolver error serialization. */
export function __serializeConfigResolveErrorForTests(error: unknown) {
  return serializeConfigResolveError(error);
}

function deferredErrorCauseExpression(error: DeferredConfigResolveError): string {
  if (error.cause === undefined) return "";
  return `, { cause: ${
    typeof error.cause === "object" && error.cause !== null && "constructorName" in error.cause
      ? deferredErrorConstructorExpression(error.cause)
      : configCodeLiteral(error.cause)
  } }`;
}

function deferredErrorConstructorExpression(error: DeferredConfigResolveError): string {
  const cause = deferredErrorCauseExpression(error);
  const assignments = [
    error.name !== error.constructorName ? `failure.name = ${configCodeLiteral(error.name)};` : "",
    error.code ? `failure.code = ${configCodeLiteral(error.code)};` : "",
  ].filter(Boolean).join(" ");
  return `(() => { const failure = new ${error.constructorName}(${
    configCodeLiteral(error.message)
  }${cause}); ${assignments} return failure; })()`;
}

export function deferredConfigResolveErrorExpression(error: unknown): string {
  const serialized = serializeConfigResolveError(error);
  return `(() => { throw ${deferredErrorConstructorExpression(serialized)}; })()`;
}

export function configImportMetaResolveError(message: string): Error & { code?: string } {
  const error = new Error(message) as Error & { code?: string };
  if (ReflectApply(StringPrototypeIncludes, message, ["Could not resolve"]) as boolean) {
    error.code = "ERR_MODULE_NOT_FOUND";
  }
  return error;
}
