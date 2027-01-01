// Capture the collection and reflection intrinsics before trusted executable
// project configuration can mutate the shared host realm. Hosted configuration
// crosses a tenant boundary later in the same process, so its cache identity,
// singleflight state, and immutable result must not depend on ambient methods.
export const IntrinsicMap = Map;
export const IntrinsicSet = Set;
export const ArrayIsArray = Array.isArray;
export const IntrinsicPromise = Promise;
export const IntrinsicString = String;
export const IntrinsicTypeError = TypeError;
export const IntrinsicJSON = JSON;
export const IntrinsicTextDecoder = TextDecoder;
export const IntrinsicErrorPrototype = Error.prototype;
export const IntrinsicObjectPrototype = Object.prototype;
export const IntrinsicWeakMap = WeakMap;
export const IntrinsicWeakSet = WeakSet;
export const IntrinsicAbortController = AbortController;
export const IntrinsicURL = URL;
export const EncodeURIComponent = encodeURIComponent;
export const JSONParse = JSON.parse;
export const JSONStringify = JSON.stringify;
export const DecodeURIComponent = decodeURIComponent;
export const IntrinsicCrypto = crypto;
export const CryptoRandomUUID = crypto.randomUUID;
export const AbortControllerPrototypeAbort = AbortController.prototype.abort;
export const EventTargetPrototypeAddEventListener = EventTarget.prototype.addEventListener;
export const EventTargetPrototypeRemoveEventListener = EventTarget.prototype.removeEventListener;
const MapPrototypeClear = Map.prototype.clear;
const MapPrototypeDelete = Map.prototype.delete;
const MapPrototypeForEach = Map.prototype.forEach;
const MapPrototypeGet = Map.prototype.get;
const MapPrototypeSet = Map.prototype.set;
export const MathMin = Math.min;
export const NumberPrototypeToString = Number.prototype.toString;
export const ObjectCreate = Object.create;
export const ObjectDefineProperty = Object.defineProperty;
export const ObjectFreeze = Object.freeze;
export const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
export const ObjectGetPrototypeOf = Object.getPrototypeOf;
export const ObjectIsFrozen = Object.isFrozen;
export const PromisePrototypeThen = Promise.prototype.then;
export const PromiseReject = Promise.reject;
export const PromiseResolve = Promise.resolve;
export const PromiseWithResolvers = Promise.withResolvers;
export const ReflectApply = Reflect.apply;
export const RegExpPrototypeExec = RegExp.prototype.exec;
export const ReflectGet = Reflect.get;
export const ReflectSet = Reflect.set;
export const StringPrototypeIncludes = String.prototype.includes;
export const StringPrototypeIndexOf = String.prototype.indexOf;
export const StringPrototypeEndsWith = String.prototype.endsWith;
export const StringPrototypeReplaceAll = String.prototype.replaceAll;
export const StringPrototypeSlice = String.prototype.slice;
export const StringPrototypeSplit = String.prototype.split;
export const StringPrototypeStartsWith = String.prototype.startsWith;
export const StringPrototypeToLowerCase = String.prototype.toLowerCase;
export const StringPrototypeTrim = String.prototype.trim;
export const SetPrototypeAdd = Set.prototype.add;
export const SetPrototypeForEach = Set.prototype.forEach;
export const SetPrototypeHas = Set.prototype.has;
export const ReflectDeleteProperty = Reflect.deleteProperty;
export const ReflectOwnKeys = Reflect.ownKeys;
export const SymbolToPrimitive = Symbol.toPrimitive;
export const SymbolSpecies = Symbol.species;
export const SymbolToStringTag = Symbol.toStringTag;
export const TextDecoderPrototypeDecode = TextDecoder.prototype.decode;
const WeakMapPrototypeGet = WeakMap.prototype.get;
const WeakMapPrototypeSet = WeakMap.prototype.set;
const WeakSetPrototypeAdd = WeakSet.prototype.add;
const WeakSetPrototypeHas = WeakSet.prototype.has;

export type RuntimeReflectionRecord = Record<PropertyKey, unknown>;

export function stringStartsWith(value: string, search: string): boolean {
  return ReflectApply(StringPrototypeStartsWith, value, [search]) as boolean;
}

export function stringIncludes(value: string, search: string): boolean {
  return ReflectApply(StringPrototypeIncludes, value, [search]) as boolean;
}

export function stringEndsWith(value: string, search: string): boolean {
  return ReflectApply(StringPrototypeEndsWith, value, [search]) as boolean;
}

export function stringIndexOf(value: string, search: string, position?: number): number {
  return ReflectApply(StringPrototypeIndexOf, value, [search, position]) as number;
}

export function stringSlice(value: string, start: number, end?: number): string {
  return ReflectApply(StringPrototypeSlice, value, [start, end]) as string;
}

export function getPrototypeOf(value: object): object | null {
  return ReflectApply(ObjectGetPrototypeOf, Object, [value]) as object | null;
}

export function reflectGet(value: RuntimeReflectionRecord, key: PropertyKey): unknown {
  return ReflectApply(ReflectGet, Reflect, [value, key]) as unknown;
}

export function mapGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  return ReflectApply(MapPrototypeGet, map, [key]) as V | undefined;
}

export function mapSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  ReflectApply(MapPrototypeSet, map, [key, value]);
}

export function mapDelete<K, V>(map: Map<K, V>, key: K): boolean {
  return ReflectApply(MapPrototypeDelete, map, [key]) as boolean;
}

export function mapClear<K, V>(map: Map<K, V>): void {
  ReflectApply(MapPrototypeClear, map, []);
}

export function mapForEach<K, V>(
  map: Map<K, V>,
  callback: (value: V, key: K) => void,
): void {
  ReflectApply(MapPrototypeForEach, map, [callback]);
}

export function weakMapGet<K extends object, V>(
  map: WeakMap<K, V>,
  key: K,
): V | undefined {
  return ReflectApply(WeakMapPrototypeGet, map, [key]) as V | undefined;
}

export function weakMapSet<K extends object, V>(
  map: WeakMap<K, V>,
  key: K,
  value: V,
): void {
  ReflectApply(WeakMapPrototypeSet, map, [key, value]);
}

export function weakSetHas<T extends object>(set: WeakSet<T>, value: T): boolean {
  return ReflectApply(WeakSetPrototypeHas, set, [value]) as boolean;
}

export function weakSetAdd<T extends object>(set: WeakSet<T>, value: T): void {
  ReflectApply(WeakSetPrototypeAdd, set, [value]);
}

export function setAdd<T>(set: Set<T>, value: T): Set<T> {
  return ReflectApply(SetPrototypeAdd, set, [value]) as Set<T>;
}

export function setHas<T>(set: Set<T>, value: T): boolean {
  return ReflectApply(SetPrototypeHas, set, [value]) as boolean;
}

export function freezeObject<T>(value: T): T {
  return ReflectApply(ObjectFreeze, Object, [value]) as T;
}

export function ownKeys(value: object): PropertyKey[] {
  return ReflectApply(ReflectOwnKeys, Reflect, [value]) as PropertyKey[];
}

export function getOwnPropertyDescriptor(
  value: object,
  key: PropertyKey,
): PropertyDescriptor | undefined {
  return ReflectApply(ObjectGetOwnPropertyDescriptor, Object, [value, key]) as
    | PropertyDescriptor
    | undefined;
}

export function createNullPrototypeDescriptor(): PropertyDescriptor {
  return ReflectApply(ObjectCreate, Object, [null]) as PropertyDescriptor;
}

export function isIntrinsicError(value: unknown): value is Error & RuntimeReflectionRecord {
  if (typeof value !== "object") return false;
  let prototype: object | null;
  try {
    prototype = ReflectApply(ObjectGetPrototypeOf, Object, [value]) as object | null;
    for (let depth = 0; prototype !== null && depth < 16; depth += 1) {
      if (prototype === IntrinsicErrorPrototype) return true;
      prototype = ReflectApply(ObjectGetPrototypeOf, Object, [prototype]) as object | null;
    }
  } catch {
    return false;
  }
  return false;
}

export function readOwnDataString(
  value: RuntimeReflectionRecord,
  key: PropertyKey,
): string | undefined {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = getOwnPropertyDescriptor(value, key);
  } catch {
    return undefined;
  }
  return readDataDescriptorString(descriptor);
}

export function readDataDescriptorString(
  descriptor: PropertyDescriptor | undefined,
): string | undefined {
  if (descriptor === undefined || !("value" in descriptor)) return undefined;
  return typeof descriptor.value === "string" ? descriptor.value : undefined;
}
