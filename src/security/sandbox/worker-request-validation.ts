import { isProxy } from "#veryfront/platform/compat/primordials/proxy.ts";
import type { WorkerSkillCatalogEntry } from "#veryfront/skill/worker-catalog.ts";

const apply = Reflect.apply;
const regexpTest = RegExp.prototype.test;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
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
const NativeArray = Array;
const NativeError = Error;
const defineProperty = Object.defineProperty;
const textEncoder = new TextEncoder();
const encodeText = TextEncoder.prototype.encode;
const typedArrayPrototype = getPrototypeOf(Uint8Array.prototype);
const typedArrayByteLengthGetter = typedArrayPrototype
  ? getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get
  : undefined;

export const MAX_WORKER_RECORD_ENTRIES = 4_096;
export const MAX_WORKER_VALUE_CHARS = 1024 * 1024;
export const MAX_WORKER_URL_CHARS = 64 * 1024;
export const MAX_WORKER_HEADER_UTF8_BYTES = 1024 * 1024;
export const MAX_WORKER_STRING_COLLECTION_VALUES = 16_384;
export const MAX_WORKER_STRING_COLLECTION_UTF8_BYTES = 4 * 1024 * 1024;

export type DataRecord = Record<string, unknown>;

export function matches(pattern: RegExp, value: string): boolean {
  return apply(regexpTest, pattern, [value]) as boolean;
}

export function createNullPrototypeRecord<T>(): Record<string, T> {
  return apply(objectCreate, null, [null]) as Record<string, T>;
}

export function freezeObject<T extends object>(value: T): T {
  return apply(objectFreeze, null, [value]) as T;
}

export function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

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
  ignoredSymbol?: symbol,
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
  const ignoredKeys = ignoredSymbol !== undefined && getOwnPropertyDescriptor(record, ignoredSymbol)
    ? 1
    : 0;
  if (keys.length > maxEntries || reflectedKeys.length !== keys.length + ignoredKeys) {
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

export interface StringSnapshotBudget {
  values: number;
  utf8Bytes: number;
  maxValues: number;
  maxUtf8Bytes: number;
}

export function encodeUtf8(value: string): Uint8Array {
  return apply(encodeText, textEncoder, [value]) as Uint8Array;
}

export function byteLengthOf(bytes: Uint8Array): number {
  if (!typedArrayByteLengthGetter) {
    throw new NativeError("Uint8Array byte length getter is unavailable");
  }
  return apply(typedArrayByteLengthGetter, bytes, []) as number;
}

export function defineDataProperty(
  target: DataRecord | unknown[] | WorkerSkillCatalogEntry,
  key: PropertyKey,
  value: unknown,
): void {
  defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

export function snapshotStringArray(
  value: unknown,
  field: string,
  maxLength = MAX_WORKER_RECORD_ENTRIES,
  maxStringChars = MAX_WORKER_VALUE_CHARS,
  budget?: StringSnapshotBudget,
): string[] {
  const input = requireDenseArray(value, field, maxLength);
  const output = new NativeArray<string>(input.length);
  for (let index = 0; index < input.length; index++) {
    const stringValue = requireString(
      arrayElement(input, index, field),
      field,
      maxStringChars,
    );
    if (budget) consumeStringBudget(budget, stringValue, field);
    defineDataProperty(
      output,
      NativeString(index),
      stringValue,
    );
  }
  return output;
}

export function consumeStringBudget(
  budget: StringSnapshotBudget,
  value: string,
  field: string,
): void {
  budget.values++;
  budget.utf8Bytes += byteLengthOf(encodeUtf8(value));
  if (
    budget.values > budget.maxValues ||
    budget.utf8Bytes > budget.maxUtf8Bytes
  ) {
    invalidWorkerRequest(field);
  }
}

export function snapshotStringRecord(
  value: unknown,
  field: string,
  valueMayBeArray: false,
  maxUtf8Bytes?: number,
  maxValues?: number,
): Record<string, string>;
export function snapshotStringRecord(
  value: unknown,
  field: string,
  valueMayBeArray: true,
  maxUtf8Bytes?: number,
  maxValues?: number,
): Record<string, string | string[]>;
export function snapshotStringRecord(
  value: unknown,
  field: string,
  valueMayBeArray: boolean,
  maxUtf8Bytes = MAX_WORKER_STRING_COLLECTION_UTF8_BYTES,
  maxValues = MAX_WORKER_STRING_COLLECTION_VALUES,
): Record<string, string | string[]> {
  const { record, keys } = requirePlainDataRecord(value, field);
  const output: Record<string, string | string[]> = {};
  const budget: StringSnapshotBudget = {
    values: 0,
    utf8Bytes: 0,
    maxValues,
    maxUtf8Bytes,
  };

  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    requireString(key, field, MAX_WORKER_VALUE_CHARS);
    consumeStringBudget(budget, key, field);
    const raw = readDataProperty(record, key);
    const copied = valueMayBeArray && isArray(raw)
      ? snapshotStringArray(
        raw,
        field,
        MAX_WORKER_RECORD_ENTRIES,
        MAX_WORKER_VALUE_CHARS,
        budget,
      )
      : requireString(raw, field);
    if (typeof copied === "string") {
      consumeStringBudget(budget, copied, field);
    }
    defineDataProperty(output, key, copied);
  }
  return output;
}

export function snapshotOptionalString(
  record: DataRecord,
  key: string,
  maxChars: number,
): string | undefined {
  const field = readOptionalDataProperty(record, key);
  if (!field.present || field.value === undefined) return undefined;
  return requireString(field.value, key, maxChars);
}
