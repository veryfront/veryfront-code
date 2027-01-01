import { resolveInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { isBun, isDeno, isNode } from "./runtime.ts";

export interface NativeBrandChecks {
  isAsyncFunction(value: unknown): boolean;
  isBoxedPrimitive(value: unknown): boolean;
  isNonPlainBuiltin(value: unknown): boolean;
  isNativeError(value: unknown): boolean;
  isPromise(value: unknown): boolean;
  isProxy(value: unknown): boolean;
  isUint8Array(value: unknown): boolean;
  isWeakMap(value: unknown): boolean;
  isWeakSet(value: unknown): boolean;
}

interface HostProcess {
  getBuiltinModule?: (specifier: string) => unknown;
}

type HostRequire = (specifier: string) => unknown;

// Bun exposes this lexical binding in ESM without installing it on globalThis.
declare const require: HostRequire | undefined;

const apply = Reflect.apply;
const BigIntValueOf = BigInt.prototype.valueOf;
const box = Object;
const createObject = Object.create;
const defineProperty = Object.defineProperty;
const freeze = Object.freeze;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwnProperty = Object.prototype.hasOwnProperty;
const objectPrototype = Object.prototype;
const getPrototypeOf = Object.getPrototypeOf;
const ownKeys = Reflect.ownKeys;
const setPrototypeOf = Object.setPrototypeOf;
const SymbolValueOf = Symbol.prototype.valueOf;
const structuredCloneValue = typeof structuredClone === "function" ? structuredClone : undefined;
const DOMExceptionConstructor = typeof DOMException === "function" ? DOMException : undefined;

const nonPlainBuiltinCheckNames = [
  "isAnyArrayBuffer",
  "isArgumentsObject",
  "isArrayBufferView",
  "isBoxedPrimitive",
  "isCryptoKey",
  "isDataView",
  "isDate",
  "isGeneratorObject",
  "isKeyObject",
  "isMap",
  "isMapIterator",
  "isModuleNamespaceObject",
  "isNativeError",
  "isPromise",
  "isRegExp",
  "isSet",
  "isSetIterator",
  "isTypedArray",
  "isWeakMap",
  "isWeakSet",
] as const;

// Keep this list to immutable host predicates. JavaScript exposes additional
// native slots, such as WeakRef and FinalizationRegistry, only through methods
// that throw on an ordinary object. Probing those methods here would put
// exception allocation back on every strict JSON object this boundary serves.

function hasOwn(object: PropertyDescriptor, key: PropertyKey): boolean {
  return apply(objectHasOwnProperty, object, [key]) as boolean;
}

function readOwnDataFunction(
  source: object,
  key: PropertyKey,
): ((...args: unknown[]) => unknown) | undefined {
  const descriptor = getOwnPropertyDescriptor(source, key);
  if (!descriptor || !hasOwn(descriptor, "value")) return undefined;
  return typeof descriptor.value === "function" ? descriptor.value : undefined;
}

const weakRefDeref = typeof WeakRef === "function"
  ? readOwnDataFunction(WeakRef.prototype, "deref")
  : undefined;
const finalizationRegistryUnregister = typeof FinalizationRegistry === "function"
  ? readOwnDataFunction(FinalizationRegistry.prototype, "unregister")
  : undefined;
const urlHrefGet = typeof URL === "function"
  ? getOwnPropertyDescriptor(URL.prototype, "href")?.get
  : undefined;
const urlSearchParamsToString = typeof URLSearchParams === "function"
  ? readOwnDataFunction(URLSearchParams.prototype, "toString")
  : undefined;
const headersHas = typeof Headers === "function"
  ? readOwnDataFunction(Headers.prototype, "has")
  : undefined;
const requestUrlGet = typeof Request === "function"
  ? (resolveInheritedGetter(Request.prototype, "url"))
  : undefined;
const responseStatusGet = typeof Response === "function"
  ? getOwnPropertyDescriptor(Response.prototype, "status")?.get
  : undefined;
const abortControllerSignalGet = typeof AbortController === "function"
  ? getOwnPropertyDescriptor(AbortController.prototype, "signal")?.get
  : undefined;
const formDataHas = typeof FormData === "function"
  ? readOwnDataFunction(FormData.prototype, "has")
  : undefined;
const webIdlBrandSymbol = (() => {
  if (typeof URL !== "function") return undefined;
  try {
    const sample = new URL("https://example.com");
    const keys = ownKeys(sample);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (typeof key !== "symbol") continue;
      const descriptor = getOwnPropertyDescriptor(sample, key);
      if (descriptor?.value === key) return key;
    }
  } catch {
    // URL construction is unavailable in this host.
  }
  return undefined;
})();
const nativeSlotProbeToken = createObject(null);
const nativeSlotProbeName = "x-veryfront-brand-probe";
const noArguments: unknown[] = [];
const nativeSlotProbeArguments = [nativeSlotProbeToken];
const nativeSlotProbeNameArguments = [nativeSlotProbeName];
const NativeErrorConstructor = Error;
const structuredCloneTransferIteratorResult = freeze({ done: true, value: undefined });
const structuredCloneEmptyTransferIterator = freeze({
  next: () => structuredCloneTransferIteratorResult,
});
const structuredCloneEmptyTransferList = freeze(
  defineProperty([], Symbol.iterator, {
    configurable: false,
    enumerable: false,
    value: () => structuredCloneEmptyTransferIterator,
    writable: false,
  }),
);
const structuredCloneOptions = freeze({ transfer: structuredCloneEmptyTransferList });

function hasNativeSlot(
  value: unknown,
  method: ((this: unknown, ...args: unknown[]) => unknown) | undefined,
  args: unknown[] = noArguments,
): boolean {
  if (method === undefined) return false;
  try {
    apply(method, value, args);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run native-slot probes that are expected to throw without collecting a stack
 * trace for each error, which costs more than the probe itself.
 *
 * `read` must run only captured native methods: an error that project code
 * creates inside it would have no stack. The limit is left alone unless it is a
 * plain writable number, so this never calls a project-defined setter.
 */
export function withoutProbeStackTraces<T>(read: () => T): T {
  const descriptor = getOwnPropertyDescriptor(NativeErrorConstructor, "stackTraceLimit");
  if (
    descriptor === undefined || !hasOwn(descriptor, "value") ||
    typeof descriptor.value !== "number" || descriptor.writable !== true
  ) {
    return read();
  }
  NativeErrorConstructor.stackTraceLimit = 0;
  try {
    return read();
  } finally {
    NativeErrorConstructor.stackTraceLimit = descriptor.value;
  }
}

function isReflectableValue(value: unknown): value is object {
  return (typeof value === "object" || typeof value === "function") && value !== null;
}

function hasOnlyOwnDataProperties(value: unknown): boolean {
  if (!isReflectableValue(value)) return false;
  let keys: Array<string | symbol>;
  try {
    keys = ownKeys(value);
  } catch {
    return false;
  }
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    if (key === undefined) return false;
    const descriptor = getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !hasOwn(descriptor, "value")) return false;
  }
  return true;
}

function hasOnlyShallowCloneSafeOwnData(value: unknown): boolean {
  if (!isReflectableValue(value)) return false;
  const keys = ownKeys(value);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    if (key === undefined) return false;
    const descriptor = getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !hasOwn(descriptor, "value")) return false;
    const fieldType = typeof descriptor.value;
    if (fieldType === "object" && descriptor.value !== null) return false;
    if (fieldType === "function" || fieldType === "symbol") return false;
  }
  return true;
}

function hasUnsupportedNativeClone(value: unknown): boolean {
  if (
    structuredCloneValue === undefined || DOMExceptionConstructor === undefined ||
    !hasOnlyShallowCloneSafeOwnData(value)
  ) {
    return false;
  }
  try {
    apply(structuredCloneValue, globalThis, [value, structuredCloneOptions]);
    return false;
  } catch (error) {
    return error instanceof DOMExceptionConstructor && error.name === "DataCloneError";
  }
}

function hasWebIdlBrandDataProperty(value: unknown): boolean {
  if (webIdlBrandSymbol === undefined || !isReflectableValue(value)) return false;
  const descriptor = getOwnPropertyDescriptor(value, webIdlBrandSymbol);
  return descriptor?.value === webIdlBrandSymbol;
}

function hasPrototypeDisguisedNativeSlot(value: unknown): boolean {
  if (!isReflectableValue(value)) return false;
  try {
    if (
      getPrototypeOf(value) !== objectPrototype ||
      !hasOnlyOwnDataProperties(value)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return withoutProbeStackTraces(() =>
    hasNativeSlot(value, weakRefDeref) ||
    hasNativeSlot(value, finalizationRegistryUnregister, nativeSlotProbeArguments) ||
    hasNativeSlot(value, urlHrefGet) ||
    hasNativeSlot(value, urlSearchParamsToString) ||
    hasNativeSlot(value, headersHas, nativeSlotProbeNameArguments) ||
    hasNativeSlot(value, requestUrlGet) ||
    hasNativeSlot(value, responseStatusGet) ||
    hasNativeSlot(value, abortControllerSignalGet) ||
    hasNativeSlot(value, formDataHas, nativeSlotProbeNameArguments) ||
    hasWebIdlBrandDataProperty(value) ||
    hasUnsupportedNativeClone(value)
  );
}

function snapshotNativeBrandChecks(value: unknown): NativeBrandChecks | undefined {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return undefined;
  }

  const snapshot = createObject(null) as NativeBrandChecks;
  const requiredCheckNames = [
    "isAsyncFunction",
    "isBoxedPrimitive",
    "isNativeError",
    "isPromise",
    "isProxy",
    "isUint8Array",
    "isWeakMap",
    "isWeakSet",
  ] as const;
  for (let index = 0; index < requiredCheckNames.length; index++) {
    const key = requiredCheckNames[index];
    if (key === undefined) return undefined;
    const check = readOwnDataFunction(value, key);
    if (!check) return undefined;
    defineProperty(snapshot, key, {
      configurable: false,
      enumerable: true,
      value: check,
      writable: false,
    });
  }
  const nonPlainBuiltinChecks = createObject(null) as Record<
    (typeof nonPlainBuiltinCheckNames)[number],
    ((value: unknown) => boolean) | undefined
  >;
  for (let index = 0; index < nonPlainBuiltinCheckNames.length; index++) {
    const key = nonPlainBuiltinCheckNames[index];
    if (key === undefined) return undefined;
    const check = readOwnDataFunction(value, key);
    if (check) {
      defineProperty(nonPlainBuiltinChecks, key, {
        configurable: false,
        enumerable: true,
        value: check,
        writable: false,
      });
    }
  }
  freeze(nonPlainBuiltinChecks);
  const proxyCheck = snapshot.isProxy;
  const boxedPrimitiveCheck = snapshot.isBoxedPrimitive;
  const disguisedBigInt = setPrototypeOf(new box(0n), objectPrototype);
  const disguisedSymbol = setPrototypeOf(new box(Symbol()), objectPrototype);
  const needsBigIntSlotFallback = !apply(boxedPrimitiveCheck, undefined, [disguisedBigInt]);
  const needsSymbolSlotFallback = !apply(boxedPrimitiveCheck, undefined, [disguisedSymbol]);
  defineProperty(snapshot, "isNonPlainBuiltin", {
    configurable: false,
    enumerable: true,
    value: (candidate: unknown): boolean => {
      // Some optional node:util predicates consult internal symbol properties
      // on proxies. Rejecting proxies belongs to the caller's dedicated proxy
      // path, so keep this aggregate check hook-free by stopping here.
      if (apply(proxyCheck, undefined, [candidate]) === true) return false;
      for (let index = 0; index < nonPlainBuiltinCheckNames.length; index++) {
        const key = nonPlainBuiltinCheckNames[index];
        if (key === undefined) return false;
        const check = nonPlainBuiltinChecks[key];
        if (check && apply(check, undefined, [candidate]) === true) return true;
      }
      // Bun's node:util/types currently misses BigInt and Symbol boxes after
      // their visible prototype changes. Probe only the brands the loaded host
      // predicates demonstrably lack; Node and Deno retain the exception-free
      // path for ordinary strict objects.
      if (needsBigIntSlotFallback && hasNativeSlot(candidate, BigIntValueOf)) return true;
      if (needsSymbolSlotFallback && hasNativeSlot(candidate, SymbolValueOf)) return true;
      // Some Web API objects have no node:util/types predicates. Their slot
      // methods reject ordinary objects, so probe only the Object.prototype
      // shape these built-ins expose after a prototype disguise. The clone
      // fallback accepts only shallow primitive data, which keeps the boundary
      // from invoking candidate-controlled accessors. The proxy predicate above
      // makes the reflection gate hook-free.
      if (hasPrototypeDisguisedNativeSlot(candidate)) return true;
      return false;
    },
    writable: false,
  });
  return freeze(snapshot);
}

/** @internal Capture only the trusted bootstrap host's own builtin loader. */
export function captureHostBuiltinModuleLoader(hostProcess: HostProcess): unknown {
  const descriptor = getOwnPropertyDescriptor(hostProcess, "getBuiltinModule");
  // Deno lazy-loads this own property through a getter. Candidate and
  // predicate reads still use own data functions, never this host boundary.
  const loader = readOwnDataFunction(hostProcess, "getBuiltinModule");
  if (loader !== undefined) return loader;
  if (typeof descriptor?.get === "function") {
    return apply(descriptor.get, hostProcess, []);
  }
  return undefined;
}

function loadNativeBrandCheckModule(): unknown {
  if (!isBun && !isDeno && !isNode) return undefined;

  const hostProcess = (globalThis as typeof globalThis & { process?: HostProcess }).process;
  if (hostProcess) {
    const getBuiltinModule = captureHostBuiltinModuleLoader(hostProcess);
    if (typeof getBuiltinModule === "function") {
      return apply(getBuiltinModule, hostProcess, ["node:util/types"]);
    }
  }

  // Bun exposes synchronous require() in ESM. This retains compatibility with
  // Bun releases that predate process.getBuiltinModule without adding a Node
  // builtin to browser module graphs.
  if (isBun && typeof require === "function") {
    return apply(require, undefined, ["node:util/types"]);
  }

  return undefined;
}

/**
 * Immutable host brand checks captured once at the runtime trust boundary.
 * Browser and edge hosts without Node-compatible primitives remain linkable
 * and use the conservative callers in error-introspection.ts.
 */
export const nativeBrandChecks = snapshotNativeBrandChecks(
  loadNativeBrandCheckModule(),
);

if ((isBun || isDeno || isNode) && !nativeBrandChecks) {
  throw new Error(
    "The current server runtime does not expose complete node:util/types brand checks",
  );
}
