import {
  canIdentifyProxyWithoutHooks,
  isProxyWithoutHooks,
} from "#veryfront/platform/compat/error-introspection.ts";
import { pushPrivateArray } from "#veryfront/security/private-array.ts";
import { isOrdinaryRecordPrototype } from "./output-schema-observation.ts";

const ArrayIsArray = Array.isArray;
const IntrinsicWeakMap = WeakMap;
const IntrinsicReflectApply = Reflect.apply;
const IntrinsicStructuredClone = globalThis.structuredClone;
const ObjectCreate = Object.create;
const ObjectDefineProperty = Object.defineProperty;
const ObjectGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectPrototype = Object.prototype;
const ReflectOwnKeys = Reflect.ownKeys;

/** Clone inside an owned wrapper so host brand probes never inspect the candidate. */
function cloneStructuredValue<T>(value: T): T {
  return (IntrinsicReflectApply(IntrinsicStructuredClone, globalThis, [[value]]) as [T])[0];
}

function getStructuredCloneFailureFingerprint(error: unknown): string | undefined {
  if (!(error instanceof DOMException) || error.name !== "DataCloneError") {
    return undefined;
  }
  return `${error.name}\u0000${error.message}`;
}

function captureOpaqueProxyCloneFailureFingerprints(): readonly string[] {
  const revokedArrayProxy = Proxy.revocable([], {});
  revokedArrayProxy.revoke();
  const probes = [
    new Proxy({}, {}),
    new Proxy([], {}),
    new Proxy(ObjectCreate(null), {}),
    revokedArrayProxy.proxy,
  ];
  const fingerprints: string[] = [];
  for (const probe of probes) {
    try {
      cloneStructuredValue(probe);
    } catch (error) {
      const fingerprint = getStructuredCloneFailureFingerprint(error);
      if (fingerprint !== undefined && !fingerprints.includes(fingerprint)) {
        pushPrivateArray(fingerprints, fingerprint);
      }
    }
  }
  return fingerprints;
}

const OPAQUE_PROXY_CLONE_FAILURE_FINGERPRINTS = captureOpaqueProxyCloneFailureFingerprints();

function isOpaqueProxyCloneFailure(error: unknown): boolean {
  const fingerprint = getStructuredCloneFailureFingerprint(error);
  return fingerprint !== undefined &&
    OPAQUE_PROXY_CLONE_FAILURE_FINGERPRINTS.includes(fingerprint);
}

type RuntimeStateCloneFallback =
  | "root"
  | "message"
  | "provider-options"
  | "provider-bucket"
  | "cache-control"
  | "provider-metadata"
  | "opaque";

function isArrayWithoutThrowing(value: unknown): boolean {
  try {
    return ArrayIsArray(value);
  } catch {
    return false;
  }
}

function shouldRecoverOpaqueProxyContainer(
  value: unknown,
  fallback: RuntimeStateCloneFallback,
): boolean {
  return fallback === "root"
    ? isArrayWithoutThrowing(value)
    : fallback !== "opaque" && fallback !== "provider-metadata";
}

function getChildRuntimeStateCloneFallback(
  fallback: RuntimeStateCloneFallback,
  parentIsArray: boolean,
  key: PropertyKey,
  providerOptionKey: string | undefined,
): RuntimeStateCloneFallback {
  if (fallback === "root" && parentIsArray) {
    return "message";
  }
  if (fallback === "message" && key === "providerOptions") {
    return "provider-options";
  }
  if (
    fallback === "provider-options" &&
    (key === "anthropic" || key === "veryfront-cloud" || key === providerOptionKey)
  ) {
    return "provider-bucket";
  }
  if (fallback === "provider-bucket") {
    return key === "cacheControl" ? "cache-control" : "provider-metadata";
  }
  if (fallback === "cache-control") {
    return "provider-metadata";
  }
  return "opaque";
}

function copyRuntimeStateDescriptors(
  clone: unknown[] | Record<PropertyKey, unknown>,
  descriptors: PropertyDescriptorMap,
  isArray: boolean,
  clones: WeakMap<object, unknown>,
  proxyDetectionAvailable: boolean,
  fallback: RuntimeStateCloneFallback,
  providerOptionKey: string | undefined,
): void {
  const lengthDescriptor = isArray ? descriptors.length : undefined;
  for (const key of ReflectOwnKeys(descriptors)) {
    if (isArray && key === "length") {
      continue;
    }
    const descriptor = descriptors[key as keyof PropertyDescriptorMap];
    if (!descriptor) {
      continue;
    }
    if ("value" in descriptor) {
      descriptor.value = cloneRuntimeStateMutableValue(
        descriptor.value,
        clones,
        proxyDetectionAvailable,
        getChildRuntimeStateCloneFallback(fallback, isArray, key, providerOptionKey),
        providerOptionKey,
      );
    }
    ObjectDefineProperty(clone, key, descriptor);
  }
  if (lengthDescriptor) {
    ObjectDefineProperty(clone, "length", lengthDescriptor);
  }
}

interface RuntimeStateContainerInput {
  value: object;
  isArray: boolean;
}

function cloneRuntimeStateContainer(
  input: RuntimeStateContainerInput,
  clones: WeakMap<object, unknown>,
  proxyDetectionAvailable: boolean,
  fallback: RuntimeStateCloneFallback,
  providerOptionKey: string | undefined,
): unknown {
  const { value, isArray } = input;
  let prototype: object | null;
  try {
    prototype = ObjectGetPrototypeOf(value);
  } catch {
    return value;
  }
  if (!isArray && !isOrdinaryRecordPrototype(prototype)) {
    return value;
  }

  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = ObjectGetOwnPropertyDescriptors(value);
  } catch {
    return value;
  }

  let clone: unknown[] | Record<PropertyKey, unknown>;
  if (isArray) clone = [];
  else clone = ObjectCreate(prototype === null ? null : ObjectPrototype);
  clones.set(value, clone);
  copyRuntimeStateDescriptors(
    clone,
    descriptors,
    isArray,
    clones,
    proxyDetectionAvailable,
    fallback,
    providerOptionKey,
  );
  return clone;
}

function cloneRuntimeStateMutableValue(
  value: unknown,
  clones: WeakMap<object, unknown>,
  proxyDetectionAvailable: boolean,
  fallback: RuntimeStateCloneFallback,
  providerOptionKey: string | undefined,
): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (proxyDetectionAvailable && isProxyWithoutHooks(value)) {
    return value;
  }

  const existing = clones.get(value);
  if (existing !== undefined) {
    return existing;
  }

  const inspectFrameworkContainer = shouldRecoverOpaqueProxyContainer(value, fallback);
  if (!proxyDetectionAvailable && fallback === "provider-metadata") {
    // Without host-level Proxy branding, unknown provider metadata cannot be
    // reflected over safely. Keep it opaque instead of structured-cloning it,
    // which would evaluate enumerable accessors. Known cacheControl metadata
    // still follows the descriptor-first framework-container path.
    return value;
  }
  if (!proxyDetectionAvailable && !inspectFrameworkContainer) {
    try {
      const clone = cloneStructuredValue(value);
      clones.set(value, clone);
      return clone;
    } catch (error) {
      // Proxy branding is unavailable on browser and edge hosts. Compare the
      // failure with trusted, host-local Proxy failures before reflecting over
      // the value. Unlike matching engine-specific text, this remains valid
      // across engines and localized exception messages. Framework-owned
      // structured-system containers are copied from descriptors before this
      // branch so metadata accessors stay inert. Unknown values still fail
      // closed without reflective Proxy probes.
      if (
        isOpaqueProxyCloneFailure(error) ||
        getStructuredCloneFailureFingerprint(error) === undefined
      ) {
        return value;
      }
    }
  }

  const isArray = isArrayWithoutThrowing(value);
  return cloneRuntimeStateContainer(
    { value, isArray },
    clones,
    proxyDetectionAvailable,
    fallback,
    providerOptionKey,
  );
}

export function cloneRuntimeStateMutableData<T>(
  value: T,
  proxyDetectionAvailable = canIdentifyProxyWithoutHooks,
  providerOptionKey?: string,
): T {
  return cloneRuntimeStateMutableValue(
    value,
    new IntrinsicWeakMap<object, unknown>(),
    proxyDetectionAvailable,
    "root",
    providerOptionKey,
  ) as T;
}
