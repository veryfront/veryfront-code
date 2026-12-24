/**
 * Request inits and header lists for credential-bearing outbound requests,
 * built only from primitives captured when this module loads.
 *
 * Project code can share the isolate with framework egress. Two native paths
 * would otherwise hand it an outgoing `Authorization` value:
 *
 * - A `Headers` object, or an array, given to `new Headers()`,
 *   `new Request()` or `fetch()` is read through a patchable
 *   `Symbol.iterator` and iterator `next`.
 * - `new Request(url, init)` and `fetch(url, init)` read `body`, `client`,
 *   `method`, `redirect`, `signal` and the other init fields by name. In Deno
 *   2.7.7 a field the init lacks is looked up on `Object.prototype`, and a
 *   getter there runs with the init, and its `headers`, as `this`.
 *
 * So outbound code keeps headers in a native `Headers` it only touches through
 * captured methods, and hands the native call a null-prototype record inside a
 * null-prototype init that has every field as its own property.
 *
 * @module platform/compat/http/native-request-init
 */

import {
  primordialPrototypeChain,
  type PrototypeObject,
  resolveInheritedGetter,
} from "../primordials/accessor.ts";
import { lockNativeRequestInternals } from "./native-request-internals.ts";

const IntrinsicReflectApply = Reflect.apply;
const NativeHeaders = Headers;
const NativeWeakMap = WeakMap;
const NativeRequest = Request;
const ArrayIsArray = Array.isArray;
const NativeArray = Array;
const ArrayFrom = Array.from;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectPrototype = Object.prototype;
const SymbolIterator: symbol = Symbol.iterator;
const SymbolToStringTag: symbol = Symbol.toStringTag;
const ObjectCreate = Object.create;
const ObjectHasOwn = Object.hasOwn;
const ObjectKeys = Object.keys;
const NativeString = String;
const StringToLowerCase = String.prototype.toLowerCase;
const StringCharCodeAt = String.prototype.charCodeAt;
const StringSlice = String.prototype.slice;
const HeadersAppend = NativeHeaders.prototype.append;
const HeadersEntries = NativeHeaders.prototype.entries;
const HeadersIteratorNext = Object.getPrototypeOf(new NativeHeaders().entries()).next as (
  this: IterableIterator<[string, string]>,
) => IteratorResult<[string, string]>;
const FunctionHasInstance = Function.prototype[Symbol.hasInstance];
const ReflectOwnKeys = Reflect.ownKeys;
const GetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const NativeTypeError = TypeError;
const ArrayPrototype = Array.prototype;
const ArrayConstructorDescriptor = GetOwnPropertyDescriptor(ArrayPrototype, "constructor");
const SymbolSpecies: symbol = Symbol.species;
const ArraySpeciesDescriptor = GetOwnPropertyDescriptor(Array, SymbolSpecies);

// The global `Request` is not always the runtime's own constructor: a polyfill
// or a subclass installed over it keeps the native prototype further up the
// chain, where both the `headers` accessor this module captures and the
// internals a native call reaches then live. Walking that chain instead of
// reading only own properties is what keeps those reachable.
//
// Resolved, not asserted: a runtime or polyfill without a reachable `headers`
// accessor must not fail this module's load, because every outbound request
// goes through it. Only the paths that need the getter refuse, in
// `readNativeRequestHeaders`.
const RequestHeadersGetter = resolveInheritedGetter(NativeRequest.prototype, "headers");

// The captured accessors below still reach headers through these internals.
lockNativeRequestInternals();

/**
 * A native request's own `Headers`, read through the getter captured at load.
 *
 * Only the few paths that read a built request's headers need it (the
 * set-cookie paths here, the multipart content type in `pinned-fetch.ts`), so
 * an absent accessor refuses those rather than the module: a `Request`
 * polyfill that exposes `headers` as an instance field has no getter to
 * capture, and reading the property by name would run whatever project code
 * put in its place, with the request, and its `Authorization` value, as
 * `this`.
 */
export function readNativeRequestHeaders(request: Request): Headers {
  if (RequestHeadersGetter === undefined) {
    throw new NativeTypeError(
      "Refused a credential-bearing request to protect its token: the global Request has no " +
        "headers accessor on its prototype chain, so its headers cannot be read without going " +
        "through a member project code can replace. Do not replace the global Request with a " +
        "polyfill that exposes headers as an instance field.",
    );
  }
  return IntrinsicReflectApply(RequestHeadersGetter, request, []) as Headers;
}

/** Which intrinsic a snapshotted prototype belongs to, for the refusal message. */
type CheckedOwner = "Request" | "Headers";

interface PropertySnapshot {
  readonly target: PrototypeObject;
  readonly owner: CheckedOwner;
  readonly key: PropertyKey;
  readonly descriptor: PropertyDescriptor | undefined;
}

function snapshotProperty(
  target: PrototypeObject,
  owner: CheckedOwner,
  key: PropertyKey,
): PropertySnapshot {
  return { target, owner, key, descriptor: GetOwnPropertyDescriptor(target, key) };
}

/**
 * What Deno 2.7.7's own `Request` constructor and `fetch` call on the request
 * they build, with its headers in reach: `Request.prototype`'s `headers` and
 * `signal` accessors and its symbol-keyed internals, `Headers.prototype`'s
 * symbol-keyed internals (the header list), `has` (fetch checks `Accept` and
 * `Accept-Language`) and `append` (a body adds its content type). The canary
 * in `tests/integration/security/native-fetch-processing.test.ts` fails if a
 * native call starts using anything else.
 *
 * Every member is snapshotted on every prototype in the chain, with an absent
 * descriptor recorded as absent. That is what covers a `Request` subclass or
 * polyfill installed as the global: the native prototype behind it is still
 * checked, and a member added to the subclass afterwards to shadow a native
 * one turns a recorded absence into a descriptor, which refuses. Snapshotting
 * only what each prototype already owns would leave the subclass, which owns
 * nothing, unwatched — and `lockNativeRequestInternals` locks the native
 * descriptors without preventing a shadow one hop down.
 */
const NATIVE_REQUEST_PROPERTIES: readonly PropertySnapshot[] = (() => {
  const snapshots: PropertySnapshot[] = [];
  const includesSymbol = (keys: readonly symbol[], key: symbol): boolean => {
    for (let index = 0; index < keys.length; index++) {
      if (keys[index] === key) return true;
    }
    return false;
  };
  /** Every internal symbol any prototype in `chain` carries, each listed once. */
  const internalSymbols = (chain: readonly PrototypeObject[]): readonly symbol[] => {
    const symbols: symbol[] = [];
    for (let index = 0; index < chain.length; index++) {
      const keys = ReflectOwnKeys(chain[index]!);
      for (let key = 0; key < keys.length; key++) {
        const candidate = keys[key]!;
        if (typeof candidate !== "symbol") continue;
        if (candidate === SymbolIterator || candidate === SymbolToStringTag) continue;
        if (!includesSymbol(symbols, candidate)) symbols[symbols.length] = candidate;
      }
    }
    return symbols;
  };
  const addChain = (prototype: PrototypeObject, owner: CheckedOwner, keys: readonly string[]) => {
    const chain = primordialPrototypeChain(prototype);
    const symbols = internalSymbols(chain);
    for (let index = 0; index < chain.length; index++) {
      const target = chain[index]!;
      for (let key = 0; key < symbols.length; key++) {
        snapshots[snapshots.length] = snapshotProperty(target, owner, symbols[key]!);
      }
      for (let key = 0; key < keys.length; key++) {
        snapshots[snapshots.length] = snapshotProperty(target, owner, keys[key]!);
      }
    }
  };
  addChain(NativeRequest.prototype, "Request", ["headers", "signal"]);
  addChain(NativeHeaders.prototype, "Headers", ["has", "append"]);
  return Object.freeze(snapshots);
})();

interface PrototypeLink {
  readonly target: PrototypeObject;
  readonly owner: CheckedOwner;
  readonly prototype: PrototypeObject | null;
}

/**
 * Each chain's prototype links as they were at load.
 *
 * Snapshotting members alone is not enough once the global can be a subclass:
 * `Object.setPrototypeOf(Request.prototype, inserted)` puts an object the
 * snapshots never saw between the subclass and the native prototype, and a
 * native internal defined there shadows the locked one without changing any
 * descriptor on a snapshotted object. Pinning the links makes the insertion
 * itself the thing that refuses.
 */
const NATIVE_REQUEST_PROTOTYPE_LINKS: readonly PrototypeLink[] = (() => {
  const links: PrototypeLink[] = [];
  const addChain = (prototype: PrototypeObject, owner: CheckedOwner) => {
    const chain = primordialPrototypeChain(prototype);
    for (let index = 0; index < chain.length; index++) {
      const target = chain[index]!;
      links[links.length] = {
        target,
        owner,
        prototype: ObjectGetPrototypeOf(target) as PrototypeObject | null,
      };
    }
  };
  addChain(NativeRequest.prototype, "Request");
  addChain(NativeHeaders.prototype, "Headers");
  return Object.freeze(links);
})();

function isSameDescriptor(
  current: PropertyDescriptor | undefined,
  original: PropertyDescriptor | undefined,
): boolean {
  if (current === undefined || original === undefined) return current === original;
  // Own fields only: a data descriptor has no `get`, and reading it would run
  // an Object.prototype getter project code installed, with the descriptor
  // (and its value) as `this`.
  return descriptorField(current, "value") === descriptorField(original, "value") &&
    descriptorField(current, "get") === descriptorField(original, "get") &&
    descriptorField(current, "set") === descriptorField(original, "set");
}

/** A descriptor's own `value`, `get` or `set`; never an inherited one. */
export function descriptorField(
  descriptor: PropertyDescriptor,
  field: "value" | "get" | "set",
): unknown {
  return IntrinsicReflectApply(ObjectHasOwn, undefined, [descriptor, field])
    ? descriptor[field]
    : undefined;
}

/**
 * Refuse to build or send a credential-bearing request once project code has
 * replaced anything the native `Request` or `fetch` calls with the request in
 * reach. Deno calls those through the live prototypes, so no init shape keeps
 * a replacement from seeing the headers; failing the request is the only
 * safe answer.
 */
export function assertNativeRequestProcessing(): void {
  assertArrayWritesUnobserved();
  // Links first: a prototype inserted into a chain would otherwise answer for
  // members the snapshots below still find unchanged on the objects they hold.
  for (let index = 0; index < NATIVE_REQUEST_PROTOTYPE_LINKS.length; index++) {
    const link = NATIVE_REQUEST_PROTOTYPE_LINKS[index]!;
    if (ObjectGetPrototypeOf(link.target) !== link.prototype) {
      throw new NativeTypeError(
        "Refused a credential-bearing request to protect its token: the prototype chain of " +
          `${link.owner}.prototype was changed, so a member Deno's fetch calls with the request ` +
          "headers in reach can be answered by an object installed after load. Do not call " +
          "Object.setPrototypeOf on Request or Headers prototypes.",
      );
    }
  }
  for (let index = 0; index < NATIVE_REQUEST_PROPERTIES.length; index++) {
    const snapshot = NATIVE_REQUEST_PROPERTIES[index]!;
    if (
      !isSameDescriptor(
        GetOwnPropertyDescriptor(snapshot.target, snapshot.key),
        snapshot.descriptor,
      )
    ) {
      throw new NativeTypeError(
        `Refused a credential-bearing request to protect its token: ${describeMember(snapshot)} ` +
          "was replaced, and Deno's fetch calls it with the request headers in reach. " +
          "Do not patch Request or Headers members that fetch uses (use msw in tests only).",
      );
    }
  }
}

/** Digits only: every array index, and a few keys no array uses, which is fine to refuse too. */
function isIndexLikeKey(key: PropertyKey): boolean {
  if (typeof key !== "string" || key.length === 0) return false;
  for (let index = 0; index < key.length; index++) {
    const code = IntrinsicReflectApply(StringCharCodeAt, key, [index]) as number;
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

function hasOwnIndexLikeKey(target: typeof ArrayPrototype | typeof ObjectPrototype): boolean {
  // Reflect.ownKeys on these ordinary intrinsics runs no project code; the
  // values, which may be accessors, are never read.
  const keys = ReflectOwnKeys(target);
  for (let index = 0; index < keys.length; index++) {
    if (isIndexLikeKey(keys[index]!)) return true;
  }
  return false;
}

/**
 * Refuse a credential-bearing request while array writes inside the runtime
 * can be observed. Filling or iterating a native `Headers`, and the native
 * `Request` constructor even for a null-prototype record, push `[name, value]`
 * pairs onto fresh arrays and build others through `ArraySpeciesCreate`:
 *
 * - a push stores at an index the new array does not own yet, so an accessor
 *   for that index on `Array.prototype`, on `Object.prototype`, or on an
 *   object spliced into `Array.prototype`'s chain, runs with the pair;
 * - `filter`, `map` and `splice` (header `get` and `delete`) construct their
 *   result through `Array.prototype.constructor[Symbol.species]`, so a
 *   replaced constructor or species getter receives the matching entries.
 *
 * Nothing legitimate defines index-keyed members on those prototypes or swaps
 * the array species, so this check fails closed instead of trying to work
 * around them.
 */
export function assertArrayWritesUnobserved(): void {
  let member: string | undefined;
  if (hasOwnIndexLikeKey(ArrayPrototype)) member = "an index-keyed Array.prototype member";
  else if (hasOwnIndexLikeKey(ObjectPrototype)) {
    member = "an index-keyed Object.prototype member";
  } else if (ObjectGetPrototypeOf(ArrayPrototype) !== ObjectPrototype) {
    member = "Array.prototype's prototype";
  } else if (
    !isSameDescriptor(
      GetOwnPropertyDescriptor(ArrayPrototype, "constructor"),
      ArrayConstructorDescriptor,
    )
  ) {
    member = "Array.prototype.constructor";
  } else if (
    !isSameDescriptor(GetOwnPropertyDescriptor(NativeArray, SymbolSpecies), ArraySpeciesDescriptor)
  ) {
    member = "Array[Symbol.species]";
  }
  if (member === undefined) return;
  throw new NativeTypeError(
    `Refused a credential-bearing request to protect its token: ${member} was added or ` +
      "replaced, and the runtime's header handling writes the request headers into arrays " +
      "it would observe. Do not define index-keyed prototype members or replace the Array species.",
  );
}

// Object.prototype's own members as this module loaded, before project code.
const OBJECT_PROTOTYPE_MEMBERS: readonly {
  readonly key: PropertyKey;
  readonly descriptor: PropertyDescriptor | undefined;
}[] = (() => {
  const keys = ReflectOwnKeys(ObjectPrototype);
  const members = [];
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    members[members.length] = { key, descriptor: GetOwnPropertyDescriptor(ObjectPrototype, key) };
  }
  return Object.freeze(members);
})();

/**
 * Refuse a credential-bearing `node:http` request once `Object.prototype` has
 * gained or replaced a member. `http.request` copies its options with
 * `Object.assign({}, options)`, so even null-prototype options end up in an
 * ordinary object, and every option it reads that the copy lacks (`agent`,
 * `lookup`, `timeout`, ...) is looked up on `Object.prototype`, where a getter
 * would run with the copy, and its `headers`, as `this`. Unlike a Fetch init,
 * that option list is open-ended and version-dependent, so it cannot be filled
 * in ahead of time.
 */
export function assertObjectPrototypeUnchanged(): void {
  const changed = findChangedObjectPrototypeMember();
  if (changed === undefined) return;
  throw new NativeTypeError(
    "Refused a credential-bearing request to protect its token: Object.prototype member " +
      `${changed} was added or replaced after load, and node:http reads its request options ` +
      "through Object.prototype. Do not add members to Object.prototype.",
  );
}

/** The first Object.prototype key added or replaced since load, as text. */
function findChangedObjectPrototypeMember(): string | undefined {
  for (let index = 0; index < OBJECT_PROTOTYPE_MEMBERS.length; index++) {
    const member = OBJECT_PROTOTYPE_MEMBERS[index]!;
    if (
      !isSameDescriptor(GetOwnPropertyDescriptor(ObjectPrototype, member.key), member.descriptor)
    ) {
      return describeKey(member.key);
    }
  }
  const keys = ReflectOwnKeys(ObjectPrototype);
  if (keys.length === OBJECT_PROTOTYPE_MEMBERS.length) return undefined;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    let known = false;
    for (let member = 0; member < OBJECT_PROTOTYPE_MEMBERS.length; member++) {
      if (OBJECT_PROTOTYPE_MEMBERS[member]!.key === key) {
        known = true;
        break;
      }
    }
    if (!known) return describeKey(key);
  }
  return "(unknown)";
}

function describeKey(key: PropertyKey): string {
  return typeof key === "symbol" ? `[${NativeString(key)}]` : `"${NativeString(key)}"`;
}

function describeMember(snapshot: PropertySnapshot): string {
  const key = snapshot.key;
  return typeof key === "symbol"
    ? `${snapshot.owner}.prototype[${NativeString(key)}]`
    : `${snapshot.owner}.prototype.${NativeString(key)}`;
}

/** Every `RequestInit` field Deno, Node (undici) or Bun reads by name. */
export const NATIVE_REQUEST_INIT_FIELDS = Object.freeze(
  [
    "body",
    "cache",
    "client",
    "credentials",
    "dispatcher",
    "duplex",
    "headers",
    "integrity",
    "keepalive",
    "method",
    "mode",
    "priority",
    "redirect",
    "referrer",
    "referrerPolicy",
    "signal",
    "window",
  ] as const,
);

export type NativeRequestInitField = typeof NATIVE_REQUEST_INIT_FIELDS[number];

function isNativeRequestInitField(name: string): boolean {
  for (let index = 0; index < NATIVE_REQUEST_INIT_FIELDS.length; index++) {
    if (NATIVE_REQUEST_INIT_FIELDS[index] === name) return true;
  }
  return false;
}

/** Only what `init` itself holds for `field`; never an inherited value. */
export function readOwnInitField<K extends NativeRequestInitField>(
  init: RequestInit | undefined | null,
  field: K,
): (RequestInit & Record<NativeRequestInitField, unknown>)[K] | undefined {
  if (init === undefined || init === null) return undefined;
  return IntrinsicReflectApply(ObjectHasOwn, undefined, [init, field])
    ? (init as RequestInit & Record<NativeRequestInitField, unknown>)[field]
    : undefined;
}

/**
 * An iterable of pairs other than an array (a Map, a generator) as an array,
 * which the native conversion accepts too. Plain records are left alone: their
 * `Symbol.iterator` would be looked up on `Object.prototype`, where a getter
 * would run with the record, and its headers, as `this`.
 */
function toPairsIfIterable(source: HeadersInit): HeadersInit {
  if (ArrayIsArray(source) || typeof source !== "object" || source === null) return source;
  const prototype = ObjectGetPrototypeOf(source);
  if (prototype === null || prototype === ObjectPrototype) {
    // A plain record's own iterator makes it a pair sequence, as the native
    // conversion treats it; an inherited one is never looked up.
    const own = ObjectGetOwnPropertyDescriptor(source, SymbolIterator);
    if (own === undefined) return source;
    if (
      typeof descriptorField(own, "value") !== "function" &&
      typeof descriptorField(own, "get") !== "function"
    ) return source;
    return IntrinsicReflectApply(ArrayFrom, NativeArray, [source]) as [string, string][];
  }
  const iterator: unknown = (source as Record<symbol, unknown>)[SymbolIterator];
  if (typeof iterator !== "function") return source;
  return IntrinsicReflectApply(ArrayFrom, NativeArray, [source]) as [string, string][];
}

function isNativeHeaders(value: unknown): value is Headers {
  return IntrinsicReflectApply(FunctionHasInstance, NativeHeaders, [value]) as boolean;
}

const SET_COOKIE = "set-cookie";
// Record -> its set-cookie fields, which a one-value-per-name record cannot hold.
const separateSetCookies = new NativeWeakMap<object, string[]>();
const WeakMapGet = NativeWeakMap.prototype.get;
const WeakMapSet = NativeWeakMap.prototype.set;

function keepSetCookieApart(record: Record<string, string>, value: string): void {
  let values = IntrinsicReflectApply(WeakMapGet, separateSetCookies, [record]) as
    | string[]
    | undefined;
  if (values === undefined) {
    // Not a credential, so this list may use ordinary array writes.
    values = [];
    IntrinsicReflectApply(WeakMapSet, separateSetCookies, [record, values]);
  }
  values[values.length] = value;
}

/** The set-cookie fields kept beside `record`, if any. */
export function readSeparateSetCookies(record: unknown): readonly string[] | undefined {
  if (typeof record !== "object" || record === null) return undefined;
  return IntrinsicReflectApply(WeakMapGet, separateSetCookies, [record]) as
    | string[]
    | undefined;
}

function appendSetCookies(headers: Headers, record: unknown): void {
  const values = readSeparateSetCookies(record);
  if (values === undefined) return;
  for (let index = 0; index < values.length; index++) {
    IntrinsicReflectApply(HeadersAppend, headers, [SET_COOKIE, values[index]]);
  }
}

/**
 * The arguments for a native `fetch` of `input` with `init`. Usually the two
 * unchanged; when the init's header record has set-cookie fields beside it,
 * a Request built from the init with each of those appended on its own, and
 * an init carrying only the runtime-specific `client`.
 */
export function nativeFetchArguments(
  input: RequestInfo | URL,
  init: RequestInit,
): [RequestInfo | URL, RequestInit | undefined] {
  const headers = readOwnInitField(init, "headers");
  if (readSeparateSetCookies(headers) === undefined) return [input, init];
  const client = readOwnInitField(init, "client" as never);
  const request = new NativeRequest(input, createNativeRequestInit(init, { client: undefined }));
  appendSetCookies(readNativeRequestHeaders(request), headers);
  return [
    request,
    client === undefined ? undefined : createNativeRequestInit(undefined, { client }),
  ];
}

/** `new Request(input, init)`, with the init record's set-cookie fields kept apart. */
export function createNativeRequest(input: RequestInfo | URL, init: RequestInit): Request {
  const request = new NativeRequest(input, init);
  const headers = readOwnInitField(init, "headers");
  // Read the request's headers only when there is a set-cookie field to append,
  // so a runtime whose `Request` has no captured getter still serves every
  // other request.
  if (readSeparateSetCookies(headers) !== undefined) {
    appendSetCookies(readNativeRequestHeaders(request), headers);
  }
  return request;
}

/**
 * A native `Headers` holding `source`, copied without running anything
 * project code can replace. A `Headers` source is read with captured
 * iteration, an array by index, and a record by its own keys.
 */
export function copyNativeHeaders(source: HeadersInit | undefined | null): Headers {
  // Checked here, at the fill itself, so no caller can let project code run
  // between its own check and this point.
  assertArrayWritesUnobserved();
  const headers = new NativeHeaders();
  if (source === undefined || source === null) return headers;
  if (isNativeHeaders(source)) {
    const iterator = IntrinsicReflectApply(HeadersEntries, source, []) as IterableIterator<
      [string, string]
    >;
    while (true) {
      const step = IntrinsicReflectApply(HeadersIteratorNext, iterator, []) as IteratorResult<
        [string, string]
      >;
      if (step.done) return headers;
      IntrinsicReflectApply(HeadersAppend, headers, [step.value[0], step.value[1]]);
    }
  }
  source = toPairsIfIterable(source);
  if (ArrayIsArray(source)) {
    for (let index = 0; index < source.length; index++) {
      const pair = source[index] as readonly unknown[];
      if (!ArrayIsArray(pair) || pair.length !== 2) {
        throw new TypeError("Header pairs must contain exactly a name and a value");
      }
      IntrinsicReflectApply(HeadersAppend, headers, [
        NativeString(pair[0]),
        NativeString(pair[1]),
      ]);
    }
    return headers;
  }
  const record = source as Record<string, string>;
  const names = ObjectKeys(record);
  for (let index = 0; index < names.length; index++) {
    const name = names[index]!;
    IntrinsicReflectApply(HeadersAppend, headers, [name, NativeString(record[name])]);
  }
  appendSetCookies(headers, record);
  return headers;
}

/**
 * `headers` as a null-prototype record for a native constructor or `fetch`,
 * which then reads it by own key rather than through iteration. `Headers`
 * already joins the values of a repeated name. `set-cookie` fields cannot be
 * joined without corrupting them (`Expires=` dates hold commas), so they stay
 * out of the record and travel beside it (see {@link nativeFetchArguments}).
 */
export function toNativeHeaderRecord(headers: Headers): Record<string, string> {
  // Native iteration pushes every entry onto a fresh array: checked at the read.
  assertArrayWritesUnobserved();
  const record = ObjectCreate(null) as Record<string, string>;
  const iterator = IntrinsicReflectApply(HeadersEntries, headers, []) as IterableIterator<
    [string, string]
  >;
  while (true) {
    const step = IntrinsicReflectApply(HeadersIteratorNext, iterator, []) as IteratorResult<
      [string, string]
    >;
    if (step.done) return record;
    // Indexed, not destructured: destructuring runs Array.prototype's iterator.
    const name = step.value[0];
    const value = step.value[1];
    if (name === SET_COOKIE) {
      keepSetCookieApart(record, value);
      continue;
    }
    record[name] = IntrinsicReflectApply(ObjectHasOwn, undefined, [record, name])
      ? `${record[name]}, ${value}`
      : value;
  }
}

function isHttpWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/** Fetch's header-value normalisation: strip leading and trailing HTTP whitespace. */
function normalizeHeaderValue(value: string): string {
  let start = 0;
  let end = value.length;
  while (
    start < end &&
    isHttpWhitespace(IntrinsicReflectApply(StringCharCodeAt, value, [start]) as number)
  ) {
    start++;
  }
  while (
    end > start &&
    isHttpWhitespace(IntrinsicReflectApply(StringCharCodeAt, value, [end - 1]) as number)
  ) {
    end--;
  }
  return IntrinsicReflectApply(StringSlice, value, [start, end]) as string;
}

function appendToRecord(record: Record<string, string>, name: unknown, value: unknown): void {
  const key = IntrinsicReflectApply(StringToLowerCase, NativeString(name), []) as string;
  // Each value is normalised before it is joined, as Headers would do.
  const text = normalizeHeaderValue(NativeString(value));
  if (key === SET_COOKIE) {
    keepSetCookieApart(record, text);
    return;
  }
  record[key] = IntrinsicReflectApply(ObjectHasOwn, undefined, [record, key])
    ? `${record[key]}, ${text}`
    : text;
}

/**
 * An array or record header init as a null-prototype record, built without a
 * native `Headers`: filling one pushes onto internal arrays, which a setter on
 * an `Array.prototype` index would observe. The native call validates the
 * names and values when it reads the record.
 */
function toNativeHeaderRecordFromInit(source: HeadersInit): Record<string, string> {
  const record = ObjectCreate(null) as Record<string, string>;
  source = toPairsIfIterable(source);
  if (ArrayIsArray(source)) {
    for (let index = 0; index < source.length; index++) {
      const pair = source[index] as readonly unknown[];
      if (!ArrayIsArray(pair) || pair.length !== 2) {
        throw new TypeError("Header pairs must contain exactly a name and a value");
      }
      appendToRecord(record, pair[0], pair[1]);
    }
    return record;
  }
  const names = ObjectKeys(source);
  for (let index = 0; index < names.length; index++) {
    const name = names[index]!;
    appendToRecord(record, name, (source as Record<string, string>)[name]);
  }
  return record;
}

/**
 * A null-prototype init with every native field as an own property: the own
 * fields of `base` (non-enumerable ones included), then `fields` on top, and
 * `undefined` for the rest. The
 * headers become a null-prototype record, so the native call never iterates
 * them. Own `undefined` fields also survive a later `{ ...init }` spread, which
 * would otherwise produce an ordinary object that inherits them again.
 */
export function createNativeRequestInit(
  base: RequestInit | undefined | null,
  fields: RequestInit & Record<string, unknown> = {},
): RequestInit {
  const init = ObjectCreate(null) as Record<string, unknown>;
  for (let index = 0; index < NATIVE_REQUEST_INIT_FIELDS.length; index++) {
    // Own fields of `base`, enumerable or not, as the native conversion reads
    // them; nothing inherited.
    const field = NATIVE_REQUEST_INIT_FIELDS[index]!;
    init[field] = readOwnInitField(base, field);
  }
  if (base !== undefined && base !== null) {
    // Runtime-specific extras the list does not name. Named fields were read
    // above; reading an accessor twice could yield a different value.
    const names = ObjectKeys(base);
    for (let index = 0; index < names.length; index++) {
      const name = names[index]!;
      if (isNativeRequestInitField(name)) continue;
      init[name] = (base as Record<string, unknown>)[name];
    }
  }
  const overrides = ObjectKeys(fields);
  for (let index = 0; index < overrides.length; index++) {
    const name = overrides[index]!;
    init[name] = fields[name];
  }
  const headers = init.headers;
  if (headers !== undefined && headers !== null) {
    // Even an ordinary record is rebuilt: the native conversion first looks up
    // its `Symbol.iterator`, which an ordinary object inherits.
    const record = isNativeHeaders(headers)
      ? toNativeHeaderRecord(headers)
      : toNativeHeaderRecordFromInit(headers as HeadersInit);
    // A record rebuilt from one that had set-cookie fields beside it keeps them.
    const carried = readSeparateSetCookies(headers);
    if (carried !== undefined) {
      for (let index = 0; index < carried.length; index++) {
        keepSetCookieApart(record, carried[index]!);
      }
    }
    init.headers = record;
  }
  return init as RequestInit;
}
