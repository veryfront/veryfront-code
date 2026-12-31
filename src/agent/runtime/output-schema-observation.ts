import {
  canIdentifyProxyWithoutHooks,
  isProxyWithoutHooks,
} from "#veryfront/platform/compat/error-introspection.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import { forEachPrivateArray, pushPrivateArray } from "#veryfront/security/private-array.ts";
import { readStructuredAgentOutput } from "../output-schema.ts";
import type { RuntimeGenerateTextResult } from "./runtime-tool-types.ts";

const ArrayIsArray = Array.isArray;
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicWeakMap = WeakMap;
const MathMin = Math.min;
const NumberIsFinite = Number.isFinite;
const ObjectCreate = Object.create;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectHasOwn = Object.hasOwn;
const ObjectPrototype = Object.prototype;
const ReflectOwnKeys = Reflect.ownKeys;
const WeakMapGet = IntrinsicWeakMap.prototype.get;
const WeakMapSet = IntrinsicWeakMap.prototype.set;

export function isOrdinaryRecordPrototype(prototype: unknown): boolean {
  if (prototype === null || prototype === ObjectPrototype) {
    return true;
  }
  if (typeof prototype !== "object" && typeof prototype !== "function") {
    return false;
  }
  if (isProxyWithoutHooks(prototype)) {
    return false;
  }
  try {
    return ObjectGetPrototypeOf(prototype) === null;
  } catch {
    return false;
  }
}

type OutputSchemaObservationSnapshotStatus = "complete" | "partial" | "unsupported";

interface OutputSchemaObservationSnapshot {
  value: unknown;
  status: OutputSchemaObservationSnapshotStatus;
  reasons: string[];
}

interface OutputSchemaObservationSnapshotContext {
  seen: WeakMap<object, true>;
  remainingNodes: number;
}

const OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT = "[unsupported object]";
const OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_ACCESSOR = "[unsupported accessor]";
const OUTPUT_SCHEMA_OBSERVATION_MAX_DEPTH = 32;
const OUTPUT_SCHEMA_OBSERVATION_MAX_ARRAY_ITEMS = 100;
const OUTPUT_SCHEMA_OBSERVATION_MAX_OBJECT_KEYS = 100;
const OUTPUT_SCHEMA_OBSERVATION_MAX_NODES = 1_000;

function addOutputSchemaObservationReason(reasons: string[], reason: string): void {
  for (let index = 0; index < reasons.length; index++) {
    if (ObjectHasOwn(reasons, index) && reasons[index] === reason) return;
  }
  pushPrivateArray(reasons, reason);
}

function createOutputSchemaSnapshotContext(): OutputSchemaObservationSnapshotContext {
  return {
    seen: new IntrinsicWeakMap<object, true>(),
    remainingNodes: OUTPUT_SCHEMA_OBSERVATION_MAX_NODES,
  };
}

function snapshotOutputSchemaArrayItem(
  property: PropertyDescriptor | undefined,
  context: OutputSchemaObservationSnapshotContext,
  depth: number,
): OutputSchemaObservationSnapshot {
  if (property && ObjectHasOwn(property, "value")) {
    return snapshotOutputSchemaObservationValue(property.value, context, depth + 1);
  }
  if (property) {
    return {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_ACCESSOR,
      status: "partial",
      reasons: ["accessor_property"],
    };
  }
  return { value: null, status: "complete", reasons: [] };
}

function snapshotOutputSchemaArray(
  value: unknown,
  context: OutputSchemaObservationSnapshotContext,
  depth: number,
  reasons: string[],
): OutputSchemaObservationSnapshot {
  const output: unknown[] = [];
  const arrayValue = value as unknown[];
  let length: number;
  try {
    length = arrayValue.length;
  } catch {
    return {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }
  const limit = MathMin(length, OUTPUT_SCHEMA_OBSERVATION_MAX_ARRAY_ITEMS);
  for (let index = 0; index < limit; index++) {
    let property: PropertyDescriptor | undefined;
    try {
      property = ObjectGetOwnPropertyDescriptor(arrayValue, index);
    } catch {
      return {
        value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
        status: "unsupported",
        reasons: ["unsupported_object"],
      };
    }
    const item = snapshotOutputSchemaArrayItem(property, context, depth);
    defineOwnDataProperty(output, index, item.value, {
      enumerable: true,
      configurable: true,
      writable: true,
    });
    forEachPrivateArray(
      item.reasons,
      (reason) => addOutputSchemaObservationReason(reasons, reason),
    );
    if (item.status === "unsupported") {
      addOutputSchemaObservationReason(reasons, "unsupported_array_item");
    }
  }
  if (length > limit) {
    defineOwnDataProperty(output, limit, `[truncated ${length - limit} items]`, {
      enumerable: true,
      configurable: true,
      writable: true,
    });
    addOutputSchemaObservationReason(reasons, "array_truncated");
  }
  return { value: output, status: reasons.length > 0 ? "partial" : "complete", reasons };
}

interface OutputSchemaObjectSnapshotState {
  output: Record<string, unknown>;
  reasons: string[];
  copiedKeys: number;
}

function snapshotOutputSchemaObjectProperty(
  key: PropertyKey | undefined,
  descriptors: PropertyDescriptorMap,
  context: OutputSchemaObservationSnapshotContext,
  depth: number,
  state: OutputSchemaObjectSnapshotState,
): boolean {
  if (typeof key !== "string") {
    addOutputSchemaObservationReason(state.reasons, "unsupported_property_key");
    return false;
  }
  const descriptor = descriptors[key];
  if (!descriptor?.enumerable) return false;
  if (state.copiedKeys >= OUTPUT_SCHEMA_OBSERVATION_MAX_OBJECT_KEYS) {
    addOutputSchemaObservationReason(state.reasons, "object_keys_truncated");
    return true;
  }
  if (context.remainingNodes <= 0) {
    addOutputSchemaObservationReason(state.reasons, "aggregate_budget_exhausted");
    return true;
  }
  if (!ObjectHasOwn(descriptor, "value")) {
    defineOwnDataProperty(state.output, key, OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_ACCESSOR, {
      enumerable: true,
      configurable: true,
      writable: true,
    });
    state.copiedKeys += 1;
    addOutputSchemaObservationReason(state.reasons, "accessor_property");
    return false;
  }
  const item = snapshotOutputSchemaObservationValue(descriptor.value, context, depth + 1);
  defineOwnDataProperty(state.output, key, item.value, {
    enumerable: true,
    configurable: true,
    writable: true,
  });
  state.copiedKeys += 1;
  forEachPrivateArray(
    item.reasons,
    (reason) => addOutputSchemaObservationReason(state.reasons, reason),
  );
  if (item.status === "unsupported") {
    addOutputSchemaObservationReason(state.reasons, "unsupported_property");
  }
  return false;
}

function snapshotOutputSchemaObject(
  value: unknown,
  context: OutputSchemaObservationSnapshotContext,
  depth: number,
  reasons: string[],
): OutputSchemaObservationSnapshot {
  const output = ObjectCreate(null) as Record<string, unknown>;
  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = ObjectGetOwnPropertyDescriptors(value);
  } catch {
    return {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }
  const state: OutputSchemaObjectSnapshotState = { output, reasons, copiedKeys: 0 };
  const descriptorKeys = ReflectOwnKeys(descriptors);
  for (let keyIndex = 0; keyIndex < descriptorKeys.length; keyIndex++) {
    if (!ObjectHasOwn(descriptorKeys, keyIndex)) continue;
    const key = descriptorKeys[keyIndex];
    if (snapshotOutputSchemaObjectProperty(key, descriptors, context, depth, state)) break;
  }
  return { value: output, status: reasons.length > 0 ? "partial" : "complete", reasons };
}

function snapshotOutputSchemaObservationValue(
  value: unknown,
  context: OutputSchemaObservationSnapshotContext = createOutputSchemaSnapshotContext(),
  depth = 0,
): OutputSchemaObservationSnapshot {
  const reasons: string[] = [];
  context.remainingNodes -= 1;
  if (context.remainingNodes < 0) {
    return {
      value: "[truncated nested data]",
      status: "partial",
      reasons: ["aggregate_budget_exhausted"],
    };
  }
  if (typeof value === "number" && !NumberIsFinite(value)) {
    // JSON has no NaN or Infinity; serializing them would silently store null.
    return {
      value: "[unsupported number]",
      status: "unsupported",
      reasons: ["unsupported_number"],
    };
  }
  if (
    value === null || typeof value === "string" || typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return { value, status: "complete", reasons };
  }
  if (typeof value !== "object") {
    return {
      value: `[unsupported ${typeof value}]`,
      status: "unsupported",
      reasons: [`unsupported_${typeof value}`],
    };
  }

  if (!canIdentifyProxyWithoutHooks || isProxyWithoutHooks(value)) {
    return {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }
  if (IntrinsicReflectApply(WeakMapGet, context.seen, [value]) === true) {
    return { value: "[circular]", status: "partial", reasons: ["circular"] };
  }
  if (depth >= OUTPUT_SCHEMA_OBSERVATION_MAX_DEPTH) {
    return {
      value: "[truncated nested data]",
      status: "partial",
      reasons: ["max_depth"],
    };
  }

  let isArray: boolean;
  try {
    isArray = ArrayIsArray(value);
  } catch {
    return {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }

  if (!isArray) {
    let prototype: object | null;
    try {
      prototype = ObjectGetPrototypeOf(value);
    } catch {
      return {
        value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
        status: "unsupported",
        reasons: ["unsupported_object"],
      };
    }
    if (!isOrdinaryRecordPrototype(prototype)) {
      return {
        value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
        status: "unsupported",
        reasons: ["unsupported_object"],
      };
    }
  }

  IntrinsicReflectApply(WeakMapSet, context.seen, [value, true]);
  if (isArray) return snapshotOutputSchemaArray(value, context, depth, reasons);
  return snapshotOutputSchemaObject(value, context, depth, reasons);
}

export function createOutputSchemaObservationFields(
  object: unknown,
): { data: unknown; object: unknown; objectEncoding: "snapshot" | undefined } {
  let snapshot: OutputSchemaObservationSnapshot;
  try {
    snapshot = snapshotOutputSchemaObservationValue(object);
  } catch {
    snapshot = {
      value: OUTPUT_SCHEMA_OBSERVATION_UNSUPPORTED_OBJECT,
      status: "unsupported",
      reasons: ["unsupported_object"],
    };
  }
  if (snapshot.status === "complete") {
    return { data: snapshot.value, object: snapshot.value, objectEncoding: undefined };
  }
  const value = {
    captureStatus: snapshot.status,
    reasons: snapshot.reasons,
    value: snapshot.value,
  };
  return {
    data: value,
    object: value,
    objectEncoding: "snapshot",
  };
}

export function withOutputSchemaObservationObject<
  TTurn extends RuntimeGenerateTextResult & { object?: unknown },
>(
  turn: TTurn,
): TTurn & { objectEncoding?: "snapshot" } {
  const structured = readStructuredAgentOutput(turn);
  if (!structured) return turn;
  return { ...turn, ...createOutputSchemaObservationFields(structured.data) };
}
