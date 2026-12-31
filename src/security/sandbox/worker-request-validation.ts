import { isProxy } from "#veryfront/platform/compat/primordials/proxy.ts";

const apply = Reflect.apply;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getPrototypeOf = Object.getPrototypeOf;
const objectKeys = Object.keys;
const ownKeys = Reflect.ownKeys;
const isArray = Array.isArray;
const NativeString = String;
const NativeTypeError = TypeError;
const objectPrototype = Object.prototype;
const arrayPrototype = Array.prototype;
const stringStartsWith = String.prototype.startsWith;
const numberIsSafeInteger = Number.isSafeInteger;

export const MAX_WORKER_RECORD_ENTRIES = 4_096;
export const MAX_WORKER_VALUE_CHARS = 1024 * 1024;

export type DataRecord = Record<string, unknown>;

export function invalidWorkerRequest(field: string): never {
  const isSourceIntegrationPolicy = field === "sourceIntegrationPolicy" ||
    apply(stringStartsWith, field, ["sourceIntegrationPolicy."]);
  throw new NativeTypeError(
    isSourceIntegrationPolicy
      ? "Invalid source integration policy manifest"
      : `Invalid worker request ${field}`,
  );
}

export function requireString(
  value: unknown,
  field: string,
  maxChars = MAX_WORKER_VALUE_CHARS,
  allowEmpty = true,
): string {
  if (
    typeof value !== "string" ||
    value.length > maxChars ||
    (!allowEmpty && value.length === 0)
  ) {
    return invalidWorkerRequest(field);
  }
  return value;
}

export function requirePlainDataRecord(
  value: unknown,
  field: string,
  maxEntries = MAX_WORKER_RECORD_ENTRIES,
): { record: DataRecord; keys: string[] } {
  if (
    value === null ||
    typeof value !== "object" ||
    isProxy(value) ||
    isArray(value)
  ) {
    return invalidWorkerRequest(field);
  }

  const prototype = getPrototypeOf(value);
  if (prototype !== objectPrototype && prototype !== null) {
    return invalidWorkerRequest(field);
  }

  const record = value as DataRecord;
  const keys = objectKeys(record);
  const reflectedKeys = ownKeys(record);
  if (keys.length > maxEntries || reflectedKeys.length !== keys.length) {
    return invalidWorkerRequest(field);
  }

  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const descriptor = getOwnPropertyDescriptor(record, key);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      return invalidWorkerRequest(field);
    }
  }

  return { record, keys };
}

export function includesExpectedKey(
  expected: readonly string[],
  key: string,
): boolean {
  for (let index = 0; index < expected.length; index++) {
    if (expected[index] === key) return true;
  }
  return false;
}

export function requireRecordShape(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  field: string,
): DataRecord {
  const { record, keys } = requirePlainDataRecord(
    value,
    field,
    required.length + optional.length,
  );

  if (keys.length < required.length) return invalidWorkerRequest(field);

  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    if (
      !includesExpectedKey(required, key) &&
      !includesExpectedKey(optional, key)
    ) {
      return invalidWorkerRequest(field);
    }
  }
  for (let index = 0; index < required.length; index++) {
    const key = required[index]!;
    if (!getOwnPropertyDescriptor(record, key)) {
      return invalidWorkerRequest(field);
    }
  }

  return record;
}

export function readDataProperty(record: DataRecord, key: string): unknown {
  const descriptor = getOwnPropertyDescriptor(record, key);
  if (!descriptor || !("value" in descriptor)) {
    return invalidWorkerRequest(key);
  }
  return descriptor.value;
}

export function readOptionalDataProperty(
  record: DataRecord,
  key: string,
): { present: false } | { present: true; value: unknown } {
  const descriptor = getOwnPropertyDescriptor(record, key);
  if (!descriptor) return { present: false };
  if (!("value" in descriptor)) return invalidWorkerRequest(key);
  return { present: true, value: descriptor.value };
}

export function requireDenseArray(
  value: unknown,
  field: string,
  maxLength = MAX_WORKER_RECORD_ENTRIES,
): unknown[] {
  if (
    !isArray(value) ||
    isProxy(value) ||
    getPrototypeOf(value) !== arrayPrototype
  ) {
    return invalidWorkerRequest(field);
  }

  const lengthDescriptor = getOwnPropertyDescriptor(value, "length");
  const length = lengthDescriptor && "value" in lengthDescriptor
    ? lengthDescriptor.value
    : undefined;
  if (
    typeof length !== "number" ||
    !numberIsSafeInteger(length) ||
    length < 0 ||
    length > maxLength
  ) {
    return invalidWorkerRequest(field);
  }

  const keys = objectKeys(value);
  const reflectedKeys = ownKeys(value);
  if (keys.length !== length || reflectedKeys.length !== length + 1) {
    return invalidWorkerRequest(field);
  }
  for (let index = 0; index < length; index++) {
    if (keys[index] !== NativeString(index)) {
      return invalidWorkerRequest(field);
    }
    const descriptor = getOwnPropertyDescriptor(value, keys[index]!);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      return invalidWorkerRequest(field);
    }
  }

  return value as unknown[];
}

export function arrayElement(values: unknown[], index: number, field: string): unknown {
  const descriptor = getOwnPropertyDescriptor(values, NativeString(index));
  if (!descriptor || !("value" in descriptor)) {
    return invalidWorkerRequest(field);
  }
  return descriptor.value;
}
