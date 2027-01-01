import type { Message } from "../types.ts";
import { isProviderReplayDelivered, readAttachedProviderMetadata } from "./provider-metadata.ts";

const ArrayIsArray = Array.isArray;
const IntrinsicWeakMap = WeakMap;
const IntrinsicReflectApply = Reflect.apply;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectHasOwn = Object.hasOwn;
const ObjectIs = Object.is;
const ObjectKeys = Object.keys;
const ObjectPrototype = Object.prototype;
const WeakMapGet = IntrinsicWeakMap.prototype.get;
const WeakMapSet = IntrinsicWeakMap.prototype.set;

function providerArraysEqual(
  left: unknown[],
  right: unknown[],
  seen: WeakMap<object, object>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (!providerValuesEqual(left[index], right[index], seen)) return false;
  }
  return true;
}

export function providerValuesEqual(
  left: unknown,
  right: unknown,
  seen: WeakMap<object, object>,
): boolean {
  if (ObjectIs(left, right)) return true;
  if (
    left === null || right === null ||
    typeof left !== "object" || typeof right !== "object"
  ) return false;

  const knownRight = IntrinsicReflectApply(WeakMapGet, seen, [left]);
  if (knownRight !== undefined) return knownRight === right;
  IntrinsicReflectApply(WeakMapSet, seen, [left, right]);

  const leftIsArray = ArrayIsArray(left);
  if (leftIsArray !== ArrayIsArray(right)) return false;
  if (leftIsArray) {
    return providerArraysEqual(left as unknown[], right as unknown[], seen);
  }

  const leftPrototype = ObjectGetPrototypeOf(left);
  const rightPrototype = ObjectGetPrototypeOf(right);
  if (
    leftPrototype !== rightPrototype ||
    leftPrototype !== ObjectPrototype && leftPrototype !== null
  ) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = ObjectKeys(leftRecord);
  const rightKeys = ObjectKeys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index++) {
    const key = leftKeys[index]!;
    if (
      !ObjectHasOwn(rightRecord, key) ||
      !providerValuesEqual(leftRecord[key], rightRecord[key], seen)
    ) return false;
  }
  return true;
}

function providerMessagesEqual(left: Message, right: Message): boolean {
  return left.role === right.role &&
    providerValuesEqual(left.parts, right.parts, new IntrinsicWeakMap()) &&
    providerValuesEqual(
      readAttachedProviderMetadata(left),
      readAttachedProviderMetadata(right),
      new IntrinsicWeakMap(),
    ) && isProviderReplayDelivered(left) === isProviderReplayDelivered(right);
}

export function providerTranscriptsEqual(
  left: readonly Message[],
  right: readonly Message[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const leftMessage = left[index]!;
    const rightMessage = right[index]!;
    if (!providerMessagesEqual(leftMessage, rightMessage)) return false;
  }
  return true;
}

export function providerTranscriptIsOrderedSubset(
  subset: readonly Message[],
  full: readonly Message[],
): boolean {
  let fullIndex = 0;
  for (let subsetIndex = 0; subsetIndex < subset.length; subsetIndex++) {
    const candidate = subset[subsetIndex]!;
    let matched = false;
    while (fullIndex < full.length) {
      const current = full[fullIndex++]!;
      if (providerMessagesEqual(candidate, current)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}
