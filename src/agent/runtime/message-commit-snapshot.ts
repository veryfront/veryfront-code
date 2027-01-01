import type { Message, MessagePart } from "../types.ts";
import { isToolResultPart } from "./tool-result-continuation.ts";
import { inheritTrustedPlatformPolicyToolResultPart } from "./skill-policy-enforcement.ts";

const ArrayIsArray = Array.isArray;
const IntrinsicWeakMap = WeakMap;
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicStructuredClone = globalThis.structuredClone;
const ObjectCreate = Object.create;
const ObjectDefineProperty = Object.defineProperty;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectHasOwn = Object.hasOwn;
const ObjectKeys = Object.keys;
const ObjectPrototype = Object.prototype;
const ReflectOwnKeys = Reflect.ownKeys;
const WeakMapGet = IntrinsicWeakMap.prototype.get;
const WeakMapSet = IntrinsicWeakMap.prototype.set;
const IntrinsicURL = URL;
const URLHrefGetter = ObjectGetOwnPropertyDescriptor(URL.prototype, "href")?.get;

function readSnapshotDescriptorValue(descriptor: PropertyDescriptor, receiver: unknown): unknown {
  if ("value" in descriptor) return descriptor.value;
  if (descriptor.get) return IntrinsicReflectApply(descriptor.get, receiver, []);
  return undefined;
}

export function cloneStructuredValuePreservingOpaque<T>(value: T, allowOpaqueObjects = false): T {
  class UnsafeInputCopyError extends TypeError {}
  const seen = new IntrinsicWeakMap<object, unknown>();
  const clone = (candidate: unknown): unknown => {
    if (candidate === null || typeof candidate !== "object") {
      try {
        return IntrinsicStructuredClone(candidate);
      } catch {
        return candidate;
      }
    }
    if (URLHrefGetter) {
      try {
        return new IntrinsicURL(IntrinsicReflectApply(URLHrefGetter, candidate, []));
      } catch {
        // The native URL getter rejects every non-URL object without invoking
        // caller hooks, so ordinary values continue through recursive clone.
      }
    }
    const existing = IntrinsicReflectApply(WeakMapGet, seen, [candidate]);
    if (existing !== undefined) return existing;
    let isArray: boolean;
    try {
      isArray = ArrayIsArray(candidate);
    } catch {
      if (allowOpaqueObjects) return candidate;
      throw new UnsafeInputCopyError("Object input cannot be safely copied");
    }
    if (isArray) return cloneArray(candidate);
    return cloneObject(candidate);
  };
  const cloneArrayFromDescriptors = (candidate: unknown, array: unknown[]): unknown => {
    try {
      // Read array descriptors without invoking a Proxy's indexed get
      // traps. Provider-visible values must not retain the caller's array.
      const descriptors = ObjectGetOwnPropertyDescriptors(candidate);
      const length = descriptors.length?.value;
      if (typeof length !== "number") throw new TypeError("Invalid array length");
      array.length = 0;
      array.length = length;
      for (let index = 0; index < length; index++) {
        const descriptor = ObjectHasOwn(descriptors, index) ? descriptors[index] : undefined;
        array[index] = descriptor
          ? clone(readSnapshotDescriptorValue(descriptor, candidate))
          : undefined;
      }
    } catch (error) {
      if (error instanceof UnsafeInputCopyError) throw error;
      if (!allowOpaqueObjects) {
        throw new UnsafeInputCopyError("Array input cannot be safely copied");
      }
      IntrinsicReflectApply(WeakMapSet, seen, [candidate, candidate]);
      return candidate;
    }
    return array;
  };
  const cloneArray = (candidate: unknown): unknown => {
    const candidateArray = candidate as unknown[];
    const array: unknown[] = [];
    IntrinsicReflectApply(WeakMapSet, seen, [candidate, array]);
    try {
      const length = candidateArray.length;
      for (let index = 0; index < length; index++) {
        array[index] = clone(candidateArray[index]);
      }
    } catch (error) {
      if (error instanceof UnsafeInputCopyError) throw error;
      return cloneArrayFromDescriptors(candidate, array);
    }
    return array;
  };
  const cloneObjectDescriptorValue = (
    descriptor: PropertyDescriptor,
    candidate: unknown,
  ): unknown => {
    if ("value" in descriptor) return clone(descriptor.value);
    if (descriptor.get) return clone(IntrinsicReflectApply(descriptor.get, candidate, []));
    return undefined;
  };
  const cloneObjectDescriptors = (
    candidate: unknown,
    descriptors: PropertyDescriptorMap,
    object: Record<PropertyKey, unknown>,
  ): unknown => {
    IntrinsicReflectApply(WeakMapSet, seen, [candidate, object]);
    for (const key of ReflectOwnKeys(descriptors)) {
      const descriptor = descriptors[key as keyof typeof descriptors];
      if (!descriptor?.enumerable) continue;
      let detachedValue: unknown;
      try {
        detachedValue = cloneObjectDescriptorValue(descriptor, candidate);
        ObjectDefineProperty(object, key, {
          value: detachedValue,
          enumerable: descriptor.enumerable,
          configurable: true,
          writable: true,
        });
      } catch (error) {
        if (error instanceof UnsafeInputCopyError) throw error;
        continue;
      }
    }
    return object;
  };
  const readSnapshotPrototype = (candidate: unknown): object | null => {
    try {
      return ObjectGetPrototypeOf(candidate);
    } catch {
      return ObjectPrototype;
    }
  };
  const cloneSpecialObject = (candidate: unknown): unknown => {
    const serialize = (candidate as { toJSON?: unknown }).toJSON;
    if (typeof serialize === "function") {
      IntrinsicReflectApply(WeakMapSet, seen, [candidate, candidate]);
      const serialized = IntrinsicReflectApply(serialize, candidate, []);
      if (serialized !== candidate) {
        const detached = clone(serialized);
        IntrinsicReflectApply(WeakMapSet, seen, [candidate, detached]);
        return detached;
      }
    }
    const detached = IntrinsicStructuredClone(candidate);
    IntrinsicReflectApply(WeakMapSet, seen, [candidate, detached]);
    return detached;
  };
  const cloneObject = (candidate: unknown): unknown => {
    let prototype: object | null;
    let descriptors: PropertyDescriptorMap;
    try {
      prototype = readSnapshotPrototype(candidate);
      if (prototype !== ObjectPrototype && prototype !== null) {
        try {
          return cloneSpecialObject(candidate);
        } catch (error) {
          if (error instanceof UnsafeInputCopyError) throw error;
          // A nested Proxy can report a native prototype while exposing an
          // ordinary record. Detach its readable fields instead of keeping a
          // caller-owned reference after native cloning rejects it.
          prototype = ObjectPrototype;
        }
      }
      descriptors = ObjectGetOwnPropertyDescriptors(candidate);
    } catch (error) {
      if (error instanceof UnsafeInputCopyError) throw error;
      if (!allowOpaqueObjects) {
        throw new UnsafeInputCopyError("Object input cannot be safely copied");
      }
      return candidate;
    }
    return cloneObjectDescriptors(
      candidate,
      descriptors,
      ObjectCreate(prototype) as Record<PropertyKey, unknown>,
    );
  };
  return clone(value) as T;
}

const PROVIDER_VISIBLE_MESSAGE_PART_FIELDS = [
  "type",
  "text",
  "signature",
  "redactedData",
  "toolCallId",
  "tool_call_id",
  "id",
  "toolName",
  "tool_name",
  "name",
  "args",
  "input",
  "inputText",
  "providerExecuted",
  "supportsDeferredResults",
  "result",
  "output",
  "sourceId",
  "url",
  "title",
  "mediaType",
  "filename",
  "estimatedTokens",
  "uploadId",
  "upload_id",
  "uploadPath",
  "upload_path",
] as const;

function avoidsAmbientMessagePartField(part: MessagePart, key: string): boolean {
  // Keep structural proxy fields and custom prototype fields compatible while
  // excluding accessors installed on the shared Object prototype.
  if (!ObjectHasOwn(ObjectPrototype, key)) return true;
  let current: object | null = part;
  while (current !== null && current !== ObjectPrototype) {
    if (ObjectHasOwn(current, key)) return true;
    current = ObjectGetPrototypeOf(current);
  }
  return false;
}

function cloneKnownMessagePartFields(part: MessagePart): MessagePart {
  const detached = ObjectCreate(ObjectPrototype) as Record<string, unknown>;
  const source = part as Record<string, unknown>;
  for (const key of PROVIDER_VISIBLE_MESSAGE_PART_FIELDS) {
    let value: unknown;
    try {
      if (!avoidsAmbientMessagePartField(part, key)) continue;
      value = source[key];
    } catch {
      continue;
    }
    if (value === undefined) continue;
    ObjectDefineProperty(detached, key, {
      value: cloneStructuredValuePreservingOpaque(value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const cloned = detached as MessagePart;
  return isToolResultPart(part) && isToolResultPart(cloned)
    ? inheritTrustedPlatformPolicyToolResultPart(part, cloned)
    : cloned;
}

function cloneOwnMessagePartFields(
  part: MessagePart,
  descriptors: PropertyDescriptorMap,
  detached: Record<string, unknown>,
): void {
  for (const key of ObjectKeys(descriptors)) {
    const descriptor = descriptors[key];
    if (!descriptor) continue;
    let value: unknown;
    try {
      value = readSnapshotDescriptorValue(descriptor, part);
    } catch {
      // Provider conversion ignores unrelated extension accessors. Preserve
      // valid structural fields when one of those accessors cannot be read.
      continue;
    }
    ObjectDefineProperty(detached, key, {
      value: cloneStructuredValuePreservingOpaque(
        value,
        !(PROVIDER_VISIBLE_MESSAGE_PART_FIELDS as readonly string[]).includes(key),
      ),
      enumerable: descriptor.enumerable,
      configurable: true,
      writable: true,
    });
  }
}

function cloneInheritedMessagePartFields(
  part: MessagePart,
  descriptors: PropertyDescriptorMap,
  detached: Record<string, unknown>,
): void {
  const source = part as Record<string, unknown>;
  for (const key of PROVIDER_VISIBLE_MESSAGE_PART_FIELDS) {
    if (ObjectHasOwn(descriptors, key)) continue;
    let value: unknown;
    try {
      if (!avoidsAmbientMessagePartField(part, key)) continue;
      value = source[key];
    } catch {
      continue;
    }
    if (value === undefined) continue;
    ObjectDefineProperty(detached, key, {
      value: cloneStructuredValuePreservingOpaque(value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
}

function cloneMessagePartForCommit(part: MessagePart): MessagePart {
  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = ObjectGetOwnPropertyDescriptors(part);
  } catch {
    // A structurally valid Proxy can expose the fields consumed by provider
    // conversion while refusing descriptor enumeration. Detach those known
    // fields individually so persistence does not introduce a new failure.
    return cloneKnownMessagePartFields(part);
  }
  const detached = ObjectCreate(ObjectPrototype) as Record<string, unknown>;
  cloneOwnMessagePartFields(part, descriptors, detached);
  cloneInheritedMessagePartFields(part, descriptors, detached);
  const cloned = detached as MessagePart;
  return isToolResultPart(part) && isToolResultPart(cloned)
    ? inheritTrustedPlatformPolicyToolResultPart(part, cloned)
    : cloned;
}

export function cloneMessageForCommit(message: Message): Message {
  const parts: MessagePart[] = [];
  for (let index = 0; index < message.parts.length; index++) {
    const part = message.parts[index];
    if (part !== undefined) parts[parts.length] = cloneMessagePartForCommit(part);
  }
  const timestamp = ObjectHasOwn(message, "timestamp") ? message.timestamp : undefined;
  const metadata = ObjectHasOwn(message, "metadata") ? message.metadata : undefined;
  const snapshot = {
    __proto__: null,
    id: message.id,
    role: message.role,
    parts,
    ...(timestamp === undefined ? {} : { timestamp }),
    ...(metadata === undefined
      ? {}
      : { metadata: cloneStructuredValuePreservingOpaque(metadata, true) }),
  };
  return snapshot;
}
