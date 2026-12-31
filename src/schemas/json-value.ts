/**
 * Defensive validation for data-only JSON values.
 *
 * Kept internal to the schemas module so runtime schemas and JSON Schema
 * adapter boundaries share one set of resource and prototype-safety checks.
 *
 * @module schemas/json-value
 */

/** Maximum nesting depth admitted by data-only JSON snapshots. */
export const JSON_VALUE_MAX_DEPTH = 128;
/** Maximum value-node count admitted by data-only JSON snapshots. */
export const JSON_VALUE_MAX_NODES = 100_000;
export const JSON_VALUE_MAX_SERIALIZED_BYTES = 4 * 1024 * 1024;
export const JSON_VALUE_MAX_STRING_BYTES = 1024 * 1024;
const JSON_VALUE_MAX_KEY_BYTES = 16 * 1024;
const NativeSet = Set;
const OBJECT_PROTOTYPE = Object.prototype;
const arrayIsArray = Array.isArray;
const jsonStringify = JSON.stringify;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const objectDefineProperty = Object.defineProperty;
const objectSetPrototypeOf = Object.setPrototypeOf;
const reflectApply = Reflect.apply;
const reflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const reflectGetPrototypeOf = Reflect.getPrototypeOf;
const reflectOwnKeys = Reflect.ownKeys;
const setAdd = Set.prototype.add;
const setDelete = Set.prototype.delete;
const setHas = Set.prototype.has;
const stringCharCodeAt: (value: string, index: number) => number = Function.prototype.call.bind(
  String.prototype.charCodeAt,
);

/** Data-only JSON shape; runtime ceilings are imposed by the snapshot entry point. */
export type BoundedJsonValue =
  | string
  | number
  | boolean
  | null
  | BoundedJsonValue[]
  | { [key: string]: BoundedJsonValue };

export type BoundedJsonPathSegment = string | number;

export type BoundedJsonSnapshot =
  | { success: true; value: BoundedJsonValue }
  | { success: false; path: readonly BoundedJsonPathSegment[] };

/** A snapshot carrying the serialized UTF-8 size its own walk measured. */
export type BoundedJsonSnapshotWithByteLength =
  | { success: true; value: BoundedJsonValue; serializedBytes: number }
  | { success: false; path: readonly BoundedJsonPathSegment[] };

type CanonicalJsonContainer =
  | BoundedJsonValue[]
  | { [key: string]: BoundedJsonValue };

interface SnapshotPathNode {
  parent: SnapshotPathNode | undefined;
  segment: BoundedJsonPathSegment;
}

interface InvalidSnapshotPath {
  path: SnapshotPathNode | undefined;
}

type SnapshotFrame =
  | {
    kind: "visit";
    value: unknown;
    depth: number;
    parent?: CanonicalJsonContainer;
    key?: string | number;
    path: SnapshotPathNode | undefined;
  }
  | { kind: "exit"; value: object };

type SnapshotVisitFrame = Extract<SnapshotFrame, { kind: "visit" }>;

function appendSnapshotPath(
  parent: SnapshotPathNode | undefined,
  segment: BoundedJsonPathSegment,
): SnapshotPathNode {
  return { parent, segment };
}

function invalidSnapshotPath(path: SnapshotPathNode | undefined): InvalidSnapshotPath {
  return { path };
}

function invalidJsonSnapshot(
  path: SnapshotPathNode | undefined,
): Extract<BoundedJsonSnapshot, { success: false }> {
  let segmentCount = 0;
  for (let current = path; current !== undefined; current = current.parent) {
    segmentCount += 1;
  }
  const segments: BoundedJsonPathSegment[] = [];
  segments.length = segmentCount;
  let index = segmentCount - 1;
  for (let current = path; current !== undefined; current = current.parent) {
    defineOwnDataProperty(segments, index, current.segment);
    index -= 1;
  }
  return { success: false, path: segments };
}

function asciiEscapeOverhead(code: number): number {
  if (code === 0x22 || code === 0x5c) return 1;
  if (code >= 0x20) return 0;
  // Backspace, tab, newline, form feed and carriage return use two
  // bytes. Other control characters use a six-byte Unicode escape.
  return code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 1 : 5;
}

// The limit applies to decoded UTF-8 bytes. The returned size includes both
// quotes, plus escape overhead unless the source was already bounded.
function snapshotStringBytes(value: string, limit: number, decoded: boolean): number | undefined {
  if (value.length > limit) return undefined;
  let bytes = value.length;
  let escapes = 0;
  let index = 0;
  while (index < value.length) {
    const code = stringCharCodeAt(value, index);
    index++;
    if (code < 0x80) {
      escapes += asciiEscapeOverhead(code);
      continue;
    }
    if (code < 0x800) {
      bytes++;
      continue;
    }
    bytes += 2;
    if (code < 0xd800 || code > 0xdfff) continue;
    const next = stringCharCodeAt(value, index);
    if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      index++; // Four UTF-8 bytes for two code units.
    } else {
      escapes += 3; // Six JSON bytes instead of three for the replacement character.
    }
  }
  if (bytes > limit) return undefined;
  return bytes + 2 + (decoded ? 0 : escapes);
}

/**
 * Creates a bounded, data-only snapshot of an unknown JSON value.
 *
 * The walk is iterative and rejects cycles, accessors, plain-object
 * prototypes other than `Object.prototype` or `null`, non-JSON properties,
 * and inputs above the documented depth, node, string, key, and
 * serialized-size limits. Only property descriptor values captured during
 * this walk are copied, so a stateful Proxy cannot change the value between
 * validation and later consumption. Rejections include the path to the
 * narrowest invalid value that could be identified without invoking caller
 * code. Boundary owners may supply explicit string and serialized byte ceilings
 * matching their existing accepted payload limits; all structural safeguards remain.
 */
export function snapshotBoundedJsonValue(
  value: unknown,
  maxStringBytes = JSON_VALUE_MAX_STRING_BYTES,
  maxSerializedBytes = JSON_VALUE_MAX_SERIALIZED_BYTES,
): BoundedJsonSnapshot {
  if (
    !numberIsSafeInteger(maxStringBytes) || maxStringBytes <= 0 ||
    !numberIsSafeInteger(maxSerializedBytes) || maxSerializedBytes <= 0
  ) return { success: false, path: [] };
  const result = snapshotBoundedJsonWithSize(value, undefined, maxStringBytes, maxSerializedBytes);
  return result.success ? { success: true, value: result.value } : result;
}

/**
 * Snapshot a value and report the serialized UTF-8 size the walk already
 * measured. A boundary that enforces its own byte ceiling on the snapshot can
 * read that size instead of reserializing the copy, which costs a second full
 * traversal and a `JSON.stringify` of every node. Limits, safeguards and
 * rejection paths are those of {@link snapshotBoundedJsonValue}. Callers
 * may tighten the node and depth ceilings during the same walk.
 */
export function snapshotBoundedJsonValueWithByteLength(
  value: unknown,
  maxStringBytes = JSON_VALUE_MAX_STRING_BYTES,
  maxSerializedBytes = JSON_VALUE_MAX_SERIALIZED_BYTES,
  { maxDepth, maxNodes } = { maxDepth: JSON_VALUE_MAX_DEPTH, maxNodes: JSON_VALUE_MAX_NODES },
): BoundedJsonSnapshotWithByteLength {
  if (
    !numberIsSafeInteger(maxStringBytes) || maxStringBytes <= 0 ||
    !numberIsSafeInteger(maxSerializedBytes) || maxSerializedBytes <= 0 ||
    !numberIsSafeInteger(maxDepth) || maxDepth < 0 || maxDepth > JSON_VALUE_MAX_DEPTH ||
    !numberIsSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > JSON_VALUE_MAX_NODES
  ) return { success: false, path: [] };
  return snapshotBoundedJsonWithSize(
    value,
    undefined,
    maxStringBytes,
    maxSerializedBytes,
    false,
    false,
    { maxDepth, maxNodes },
  );
}

/** Data-only output whose existing contract is a serialized byte budget, not request node/depth ceilings.
 * Every node, key and level still consumes the bounded byte budget. Detach copied prototypes
 * when the snapshot will be serialized after authored code may have installed toJSON hooks. */
export function snapshotByteBoundedJsonValue(
  value: unknown,
  maxBytes: number,
  detachPrototypes = false,
): BoundedJsonSnapshot {
  if (
    !numberIsSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > JSON_VALUE_MAX_SERIALIZED_BYTES
  ) return { success: false, path: [] };
  const result = snapshotBoundedJsonWithSize(
    value,
    undefined,
    maxBytes,
    maxBytes,
    true,
    detachPrototypes,
  );
  return result.success ? { success: true, value: result.value } : result;
}

/**
 * Snapshot JSON parsed from a byte-bounded source. The caller must enforce
 * maxSourceBytes on the source before parsing. Counts decoded string/key bytes
 * rather than reserialized escape sequences; depth/node/key/prototype/accessor
 * safeguards remain identical to the default snapshot. Not for authored inputs.
 */
export function snapshotBoundedParsedJsonValue(
  value: unknown,
  maxSourceBytes: number,
): BoundedJsonSnapshot {
  if (!numberIsSafeInteger(maxSourceBytes) || maxSourceBytes <= 0) {
    return { success: false, path: [] };
  }
  const result = snapshotBoundedJsonWithSize(value, maxSourceBytes);
  return result.success ? { success: true, value: result.value } : result;
}

/** Exact serialized UTF-8 size under the snapshot's existing limits, without serialization hooks. */
export function boundedJsonByteLength(value: unknown): number | undefined {
  const result = snapshotBoundedJsonWithSize(value);
  return result.success ? result.serializedBytes : undefined;
}

function snapshotBoundedJsonWithSize(
  value: unknown,
  maxSourceBytes?: number,
  maxStringBytes = JSON_VALUE_MAX_STRING_BYTES,
  maxSerializedBytes = JSON_VALUE_MAX_SERIALIZED_BYTES,
  byteBounded = false,
  detachPrototypes = false,
  { maxDepth, maxNodes } = {
    maxDepth: byteBounded ? maxSerializedBytes : JSON_VALUE_MAX_DEPTH,
    maxNodes: byteBounded ? maxSerializedBytes : JSON_VALUE_MAX_NODES,
  },
):
  | { success: true; value: BoundedJsonValue; serializedBytes: number }
  | { success: false; path: readonly BoundedJsonPathSegment[] } {
  let activePath: SnapshotPathNode | undefined;
  try {
    const activeAncestors = new NativeSet<object>();
    const stack: SnapshotStack = { frames: createWorkList(), size: 1 };
    stack.frames[0] = { kind: "visit", value, depth: 0, path: undefined };
    const maxKeyBytes = byteBounded ? maxSerializedBytes : JSON_VALUE_MAX_KEY_BYTES;
    const containerPolicy: SnapshotContainerPolicy = {
      maxNodes,
      maxKeyBytes,
      decodedBytes: maxSourceBytes !== undefined,
      detachPrototypes,
    };
    let nodeCount = 0;
    let serializedBytes = 0;
    let canonicalRoot: BoundedJsonValue | undefined;
    let rootAssigned = false;

    const addSerializedBytes = (amount: number): boolean => {
      serializedBytes += amount;
      return serializedBytes <= (maxSourceBytes ?? maxSerializedBytes);
    };

    const assign = (frame: SnapshotVisitFrame, canonical: BoundedJsonValue): void => {
      if (frame.parent === undefined) {
        canonicalRoot = canonical;
        rootAssigned = true;
        return;
      }
      if (arrayIsArray(frame.parent)) {
        defineOwnDataProperty(frame.parent, frame.key as number, canonical);
        return;
      }
      defineOwnDataProperty(frame.parent, frame.key as string, canonical);
    };

    const snapshotPrimitive = (
      frame: SnapshotVisitFrame,
      current: unknown,
    ): "assigned" | "invalid" | undefined => {
      let bytes: number | undefined;
      if (typeof current === "string") {
        bytes = snapshotStringBytes(
          current,
          maxSourceBytes ?? maxStringBytes,
          maxSourceBytes !== undefined,
        );
      } else {
        if (typeof current === "number") {
          if (!numberIsFinite(current)) return "invalid";
        } else if (current !== null && typeof current !== "boolean") {
          return undefined;
        }
        // These primitives serialize as ASCII. A number's source spelling
        // may be shorter, so keep charging only strings for parsed inputs.
        bytes = maxSourceBytes === undefined ? jsonStringify(current).length : 0;
      }
      if (bytes === undefined || !addSerializedBytes(bytes)) return "invalid";
      assign(frame, current);
      return "assigned";
    };
    const snapshotVisit = (frame: SnapshotVisitFrame): InvalidSnapshotPath | null => {
      activePath = frame.path;

      if (frame.depth > maxDepth || ++nodeCount > maxNodes) {
        return invalidSnapshotPath(frame.path);
      }

      const current = frame.value;
      const primitive = snapshotPrimitive(frame, current);
      if (primitive === "invalid") return invalidSnapshotPath(frame.path);
      if (primitive === "assigned") return null;
      if (
        current === null || typeof current !== "object" ||
        reflectApply(setHas, activeAncestors, [current]) as boolean
      ) {
        return invalidSnapshotPath(frame.path);
      }

      if (arrayIsArray(current)) {
        return snapshotArray(
          current,
          frame,
          stack,
          activeAncestors,
          addSerializedBytes,
          assign,
          containerPolicy,
        );
      }
      return snapshotObject(
        current,
        frame,
        stack,
        activeAncestors,
        addSerializedBytes,
        assign,
        containerPolicy,
      );
    };
    while (stack.size > 0) {
      const frame = stack.frames[--stack.size]!;
      stack.frames[stack.size] = undefined;
      if (frame.kind === "exit") {
        reflectApply(setDelete, activeAncestors, [frame.value]);
        continue;
      }
      const invalidPath = snapshotVisit(frame);
      if (invalidPath !== null) return invalidJsonSnapshot(invalidPath.path);
    }

    return rootAssigned
      ? { success: true, value: canonicalRoot as BoundedJsonValue, serializedBytes }
      : invalidJsonSnapshot(undefined);
  } catch {
    // Proxy traps and reflective operations can throw. Such values are not
    // data-only JSON inputs and must fail validation rather than escape it.
    return invalidJsonSnapshot(activePath);
  }
}

interface SnapshotContainerPolicy {
  readonly maxNodes: number;
  readonly maxKeyBytes: number;
  readonly decodedBytes: boolean;
  readonly detachPrototypes: boolean;
}

interface SnapshotStack {
  readonly frames: (SnapshotFrame | undefined)[];
  size: number;
}

// Reserve child visits in reverse stack order. Capture descriptors left to
// right before descending into any child, even for stateful proxies. Reuse
// the private buffer across siblings instead of resizing it for every pop.
function reserveChildren(
  stack: SnapshotStack,
  exitFrame: Extract<SnapshotFrame, { kind: "exit" }>,
  count: number,
): number {
  stack.frames[stack.size++] = exitFrame;
  stack.size += count;
  if (stack.size > stack.frames.length) stack.frames.length = stack.size;
  return stack.size - 1;
}

function snapshotArray(
  value: unknown[],
  frame: SnapshotVisitFrame,
  stack: SnapshotStack,
  activeAncestors: Set<object>,
  addSerializedBytes: (amount: number) => boolean,
  assign: (frame: SnapshotVisitFrame, canonical: BoundedJsonValue) => void,
  policy: SnapshotContainerPolicy,
): InvalidSnapshotPath | null {
  const { maxNodes, detachPrototypes } = policy;
  const ownKeys = reflectOwnKeys(value);
  const lengthDescriptor = reflectGetOwnPropertyDescriptor(value, "length");
  const length = lengthDescriptor && "value" in lengthDescriptor
    ? lengthDescriptor.value
    : undefined;
  if (
    typeof length !== "number" ||
    !numberIsSafeInteger(length) ||
    length < 0 ||
    length > maxNodes ||
    hasSymbolKey(ownKeys) ||
    ownKeys.length !== length + 1 ||
    !hasStringKey(ownKeys, "length") ||
    !addSerializedBytes(2 + (length > 0 ? length - 1 : 0))
  ) {
    return invalidSnapshotPath(frame.path);
  }

  const canonical: BoundedJsonValue[] = [];
  if (detachPrototypes) objectSetPrototypeOf(canonical, null);
  canonical.length = length;
  const last = reserveChildren(stack, { kind: "exit", value }, length);
  for (let index = 0; index < length; index++) {
    const descriptor = reflectGetOwnPropertyDescriptor(value, `${index}`);
    if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
      return invalidSnapshotPath(appendSnapshotPath(frame.path, index));
    }
    stack.frames[last - index] = {
      kind: "visit",
      value: descriptor.value,
      depth: frame.depth + 1,
      parent: canonical,
      key: index,
      path: appendSnapshotPath(frame.path, index),
    };
  }
  assign(frame, canonical);
  reflectApply(setAdd, activeAncestors, [value]);
  return null;
}

function snapshotObject(
  value: object,
  frame: SnapshotVisitFrame,
  stack: SnapshotStack,
  activeAncestors: Set<object>,
  addSerializedBytes: (amount: number) => boolean,
  assign: (frame: SnapshotVisitFrame, canonical: BoundedJsonValue) => void,
  policy: SnapshotContainerPolicy,
): InvalidSnapshotPath | null {
  const { decodedBytes, maxNodes, maxKeyBytes, detachPrototypes } = policy;
  const prototype = reflectGetPrototypeOf(value);
  if (prototype !== OBJECT_PROTOTYPE && prototype !== null) {
    return invalidSnapshotPath(frame.path);
  }

  const ownKeys = reflectOwnKeys(value);
  if (
    ownKeys.length > maxNodes ||
    hasSymbolKey(ownKeys) ||
    !addSerializedBytes(2 + (ownKeys.length > 0 ? ownKeys.length - 1 : 0))
  ) {
    return invalidSnapshotPath(frame.path);
  }

  const canonical: { [key: string]: BoundedJsonValue } = {};
  if (detachPrototypes) objectSetPrototypeOf(canonical, null);
  const last = reserveChildren(stack, { kind: "exit", value }, ownKeys.length);
  for (let index = 0; index < ownKeys.length; index++) {
    const key = ownKeys[index] as string;
    const childPath = appendSnapshotPath(frame.path, key);
    const keyBytes = snapshotStringBytes(key, maxKeyBytes, decodedBytes);
    if (keyBytes === undefined || !addSerializedBytes(keyBytes + 1)) {
      return invalidSnapshotPath(childPath);
    }

    const descriptor = reflectGetOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
      return invalidSnapshotPath(childPath);
    }
    stack.frames[last - index] = {
      kind: "visit",
      value: descriptor.value,
      depth: frame.depth + 1,
      parent: canonical,
      key,
      path: childPath,
    };
  }
  assign(frame, canonical);
  reflectApply(setAdd, activeAncestors, [value]);
  return null;
}

function hasSymbolKey(keys: readonly PropertyKey[]): boolean {
  for (let index = 0; index < keys.length; index++) {
    if (typeof keys[index] === "symbol") return true;
  }
  return false;
}

function hasStringKey(keys: readonly PropertyKey[], expected: string): boolean {
  for (let index = 0; index < keys.length; index++) {
    if (keys[index] === expected) return true;
  }
  return false;
}

/**
 * A traversal buffer that never leaves this module. Without a prototype, an
 * index write cannot reach an inherited setter, so plain appends stay own data
 * without the slow per-element `Object.defineProperty` path.
 */
function createWorkList<T>(): T[] {
  const list: T[] = [];
  objectSetPrototypeOf(list, null);
  return list;
}

/**
 * Write one own data property onto a container this walk just created.
 *
 * A plain write produces exactly the writable, enumerable, configurable own
 * property `Object.defineProperty` would, but only where the container's
 * prototype chain holds nothing under that key: a setter there would run
 * instead of the write, and a non-writable property there would reject it.
 * For a plain object `key in target` settles that, because the chain is
 * `Object.prototype` and then `null` and can be nothing else: `Object.
 * prototype` is an immutable prototype exotic object, so no Proxy can be
 * spliced in behind it and the lookup sees every link. Asking immediately
 * before each write also leaves no window for `Object.prototype` to be
 * polluted in between, which a check hoisted out of the walk would. Keys the
 * chain does answer to, such as `__proto__`, go through `defineProperty`.
 *
 * Arrays get no such guarantee and so are always defined. `Array.prototype`
 * is an ordinary object, so hostile code in the realm can reparent it to a
 * Proxy whose `has` trap answers `false` for an index while its `set` trap
 * still runs the write. The lookup would then say the index is free and be
 * wrong. Objects carry the keys and most of the nodes in a tool catalog, so
 * conceding arrays keeps nearly all of the saving.
 */
function defineOwnDataProperty(
  target: unknown[] | { [key: string]: BoundedJsonValue },
  key: PropertyKey,
  value: unknown,
): void {
  if (arrayIsArray(target) || key in target) {
    objectDefineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  (target as Record<PropertyKey, unknown>)[key] = value;
}
