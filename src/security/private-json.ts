import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

/** JSON operations captured before project discovery can replace global methods. */
export const privateJsonParse = JSON.parse;
const stringify = JSON.stringify;
const apply = Reflect.apply;
const ownKeys = Reflect.ownKeys;
const descriptor = Object.getOwnPropertyDescriptor;
const defineProperty = Object.defineProperty;
const setPrototypeOf = Object.setPrototypeOf;
const hasOwn = Object.hasOwn;
const isArray = Array.isArray;
const NativeSet = Set;
const setHas = Set.prototype.has;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const getPrototypeOf = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
const NativeTypeError = TypeError;
const dateTime = Date.prototype.getTime;
const dateIso = Date.prototype.toISOString;
const urlHref = descriptor(URL.prototype, "href")!.get!;
const numberValue = Number.prototype.valueOf;
const stringValue = String.prototype.valueOf;
const booleanValue = Boolean.prototype.valueOf;
const bigintValue = BigInt.prototype.valueOf;
const finite = Number.isFinite;
const safeInteger = Number.isSafeInteger;
const notScalar = Symbol("not-native-json-scalar");
const circularJsonErrors = createPrivateWeakStore<object, true>();

/** A private array could not be copied for serialization. */
export class PrivateJsonArrayError extends NativeTypeError {
  constructor() {
    super("Array input cannot be safely copied");
  }
}

function createPrivateJsonCircularError(): TypeError {
  const error = new NativeTypeError("Cannot serialize circular data");
  circularJsonErrors.set(error, true);
  return error;
}

export function isPrivateJsonCircularError(error: unknown): boolean {
  return error !== null && typeof error === "object" && circularJsonErrors.get(error) === true;
}

function nativeScalar(value: unknown): unknown {
  try {
    const time = apply(dateTime, value, []) as number;
    return finite(time) ? apply(dateIso, value, []) : null;
  } catch { /* Not a native date. */ }
  try {
    return apply(urlHref, value, []);
  } catch { /* Not a native URL. */ }
  try {
    return apply(numberValue, value, []);
  } catch { /* Not a boxed number. */ }
  try {
    return apply(stringValue, value, []);
  } catch { /* Not a boxed string. */ }
  try {
    return apply(booleanValue, value, []);
  } catch { /* Not a boxed boolean. */ }
  try {
    return apply(bigintValue, value, []);
  } catch { /* Not a boxed bigint. */ }
  return notScalar;
}

/** Serialize own data without invoking accessors or inherited or own toJSON methods. */
export function privateJsonStringify(
  value: unknown,
  _replacer: null = null,
  space?: string | number,
  maxNodes = 100_000,
  maxDepth = 128,
) {
  if (_replacer !== null) {
    throw new NativeTypeError("Private JSON supports data-only serialization");
  }
  return stringifyPrivateData(value, space, maxNodes, false, maxDepth);
}

/** Validate the complete public data graph while permitting ancestor cycles. */
export function validatePrivateJsonDataWithCycles(value: unknown, maxNodes = 100_000): void {
  stringifyPrivateData(value, undefined, maxNodes, true);
}

interface CopyFrame {
  input: object;
  output: object;
  keys: (string | symbol)[];
  index: number;
  depth: number;
  array: boolean;
  insideArray: boolean;
  parent: CopyFrame | undefined;
}

function stringifyPrivateData(
  value: unknown,
  space: string | number | undefined,
  maxNodes: number,
  allowCycles: boolean,
  maxDepth = 128,
) {
  if (!safeInteger(maxNodes) || maxNodes <= 0 || !safeInteger(maxDepth) || maxDepth < 0) {
    throw new NativeTypeError("Invalid private JSON structural budget");
  }
  const ancestors = new NativeSet<object>();
  let remaining = maxNodes;
  // Walk containers with explicit frames so a byte-bounded output can exceed the call stack.
  const stack: { top: CopyFrame | undefined } = { top: undefined };
  const copy = (input: unknown, depth = 0): unknown => {
    if (--remaining < 0 || depth > maxDepth) {
      throw new NativeTypeError("Private JSON data exceeds its structural limit");
    }
    if (typeof input === "function") return undefined;
    if (typeof input === "bigint") throw new NativeTypeError("Cannot serialize bigint data");
    if (input === null || typeof input !== "object") return input;
    const array = isArray(input);
    const prototype = getPrototypeOf(input);
    if (!array && prototype !== null && prototype !== objectPrototype) {
      const scalar = nativeScalar(input);
      if (scalar !== notScalar) return copy(scalar, depth + 1);
    }
    if (array) {
      try {
        if (input.length > maxNodes) throw new PrivateJsonArrayError();
      } catch {
        throw new PrivateJsonArrayError();
      }
    }
    if (apply(setHas, ancestors, [input])) {
      if (allowCycles) return null;
      throw createPrivateJsonCircularError();
    }
    apply(setAdd, ancestors, [input]);
    const output = array ? [] : {};
    setPrototypeOf(output, null);
    try {
      stack.top = {
        input,
        output,
        keys: ownKeys(input),
        index: 0,
        depth,
        array,
        insideArray: array || stack.top?.insideArray === true,
        parent: stack.top,
      };
    } catch (error) {
      if (array) throw new PrivateJsonArrayError();
      throw error;
    }
    return output;
  };
  const root = copy(value);
  try {
    while (stack.top) {
      const frame = stack.top;
      if (frame.index === frame.keys.length) {
        apply(setDelete, ancestors, [frame.input]);
        stack.top = frame.parent;
        continue;
      }
      const key = frame.keys[frame.index++]!;
      if (typeof key !== "string") continue;
      const property = descriptor(frame.input, key);
      const arrayLength = frame.array && key === "length";
      if (!property || (!property.enumerable && !arrayLength)) continue;
      if (!hasOwn(property, "value")) {
        throw new NativeTypeError("Private JSON requires data properties");
      }
      const copiedProperty = {
        __proto__: null,
        value: copy(property.value, frame.depth + 1),
        enumerable: property.enumerable,
        writable: true,
        configurable: !arrayLength,
      };
      defineProperty(frame.output, key, copiedProperty);
    }
  } catch (error) {
    if (isPrivateJsonCircularError(error)) throw error;
    if (stack.top?.insideArray) throw new PrivateJsonArrayError();
    throw error;
  }
  return stringify(root, null, space);
}
