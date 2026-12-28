import { captureInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { assertNativeHeaderProcessing } from "./native-header-processing.ts";
import { assertNativeRequestDefaults } from "./native-request-processing.ts";

/**
 * Headers used only between trusted Veryfront infrastructure components.
 *
 * These values must remain available to the host request pipeline, but they are
 * never part of the application-facing HTTP contract. In particular, `x-token`
 * may contain a service, static platform, or preview-user credential injected by
 * the proxy for project filesystem access.
 */
const apply = Reflect.apply;
const arrayIsArray = Array.isArray;
const NativeNumber = Number;
const NativeSet = Set;
const NativeHeaders = Headers;
const NativeRequest = Request;
const NativeWeakSet = WeakSet;
const weakSetAdd = NativeWeakSet.prototype.add;
const weakSetHas = NativeWeakSet.prototype.has;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const getOwnPropertySymbols = Object.getOwnPropertySymbols;
const arrayJoin = Array.prototype.join;
const arrayPush = Array.prototype.push;
const headersAppend = NativeHeaders.prototype.append;
const headersForEach = NativeHeaders.prototype.forEach;
const headersGet = NativeHeaders.prototype.get;
const numberIsSafeInteger = NativeNumber.isSafeInteger;
const objectKeys = Object.keys;
const regexpTest = RegExp.prototype.test;
const requestClone = NativeRequest.prototype.clone;
// Resolved along the prototype chain, not read as an own property: a host
// that installs `class extends Request {}` as the global (what
// @hono/node-server's serve() does) leaves the native accessors one hop up.
const readRequestBody = captureInheritedGetter<ReadableStream | null>(
  NativeRequest.prototype,
  "body",
  "Request",
);
const readRequestMethod = captureInheritedGetter<string>(
  NativeRequest.prototype,
  "method",
  "Request",
);
const readRequestSignal = captureInheritedGetter<AbortSignal>(
  NativeRequest.prototype,
  "signal",
  "Request",
);
const streamLockedGetter = getOwnPropertyDescriptor(ReadableStream.prototype, "locked")!.get!;
const streamCancel = ReadableStream.prototype.cancel;
const setAdd = NativeSet.prototype.add;
const setHas = NativeSet.prototype.has;
const readRequestHeaders = captureInheritedGetter<Headers>(
  NativeRequest.prototype,
  "headers",
  "Request",
);
const stringToLowerCase = String.prototype.toLowerCase;
const stringStartsWith = String.prototype.startsWith;
const stringSplit = String.prototype.split;
const stringTrim = String.prototype.trim;
const stringCharCodeAt = String.prototype.charCodeAt;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_DYNAMIC_DENY_HEADERS = 32;
const MAX_DYNAMIC_DENY_HEADER_NAME_LENGTH = 128;
const DEFAULT_APPLICATION_PREFLIGHT_HEADER_NAMES = ["Content-Type", "Authorization"] as const;

function setContains<T>(set: ReadonlySet<T>, value: T): boolean {
  return apply(setHas, set, [value]) as boolean;
}

function setInsert<T>(set: Set<T>, value: T): void {
  apply(setAdd, set, [value]);
}

export function isInfrastructureOnlyRequestHeader(name: string): boolean {
  const normalized = apply(stringToLowerCase, name, []) as string;
  if (apply(stringStartsWith, normalized, ["x-veryfront-"]) as boolean) {
    return true;
  }
  if (
    apply(stringStartsWith, normalized, ["x-forwarded-"]) as boolean ||
    apply(stringStartsWith, normalized, ["x-project-"]) as boolean ||
    apply(stringStartsWith, normalized, ["x-branch-"]) as boolean
  ) {
    return true;
  }
  switch (normalized) {
    case "cf-connecting-ip":
    case "fastly-client-ip":
    case "forwarded":
    case "proxy-authorization":
    case "true-client-ip":
    case "x-authoritative":
    case "x-content-source-id":
    case "x-environment":
    case "x-environment-id":
    case "x-environment-name":
    case "x-default-branch-name":
    case "x-real-ip":
    case "x-release-id":
    case "x-token":
      return true;
    default:
      return false;
  }
}

/** Keep infrastructure-only request headers out of browser preflight policy. */
export function getApplicationPreflightHeaders(
  request: Request,
  options: Pick<ApplicationRequestHeaderOptions, "denyHeaders"> = {},
): string {
  const dynamicDenyHeaders = normalizeDynamicDenyHeaders(options.denyHeaders);
  if (dynamicDenyHeaders === null) return "";

  try {
    const headers = readRequestHeaders(request);
    const requested = apply(headersGet, headers, ["access-control-request-headers"]);
    if (typeof requested !== "string" || requested.length === 0) {
      return defaultApplicationPreflightHeaders(dynamicDenyHeaders);
    }

    const names = apply(stringSplit, requested, [","]) as string[];
    const allowed: string[] = [];
    for (let index = 0; index < names.length; index++) {
      const name = apply(stringTrim, names[index], []) as string;
      const normalizedName = apply(stringToLowerCase, name, []) as string;
      if (
        name.length > 0 &&
        !isInfrastructureOnlyRequestHeader(name) &&
        !setContains(dynamicDenyHeaders, normalizedName)
      ) {
        apply(arrayPush, allowed, [name]);
      }
    }
    return allowed.length > 0
      ? apply(arrayJoin, allowed, [","]) as string
      : defaultApplicationPreflightHeaders(dynamicDenyHeaders);
  } catch {
    return defaultApplicationPreflightHeaders(dynamicDenyHeaders);
  }
}

function defaultApplicationPreflightHeaders(denyHeaders: ReadonlySet<string>): string {
  const allowed: string[] = [];
  for (const name of DEFAULT_APPLICATION_PREFLIGHT_HEADER_NAMES) {
    if (
      !isInfrastructureOnlyRequestHeader(name) &&
      !setContains(denyHeaders, apply(stringToLowerCase, name, []) as string)
    ) {
      apply(arrayPush, allowed, [name]);
    }
  }
  return apply(arrayJoin, allowed, [","]) as string;
}

export interface ApplicationRequestHeaderOptions {
  readonly denyHeaders?: readonly string[];
}

export interface ApplicationRequestOptions extends ApplicationRequestHeaderOptions {
  /** Address the application sees instead of the request's own. */
  readonly url?: string;
}

/**
 * Lowercased deny-header names as request filtering applies them, or `null` when the list
 * is invalid and filtering removes every application request header.
 */
export function normalizeDynamicDenyHeaders(
  names: readonly string[] | undefined,
): ReadonlySet<string> | null {
  try {
    if (names === undefined) return new NativeSet<string>();
    if (!arrayIsArray(names) || getOwnPropertySymbols(names).length > 0) return null;

    const descriptors = getOwnPropertyDescriptors(names);
    const lengthDescriptor = getOwnPropertyDescriptor(names, "length");
    if (
      !lengthDescriptor ||
      !("value" in lengthDescriptor) ||
      typeof lengthDescriptor.value !== "number" ||
      !numberIsSafeInteger(lengthDescriptor.value) ||
      lengthDescriptor.value > MAX_DYNAMIC_DENY_HEADERS
    ) {
      return null;
    }

    const denylist = new NativeSet<string>();
    for (let index = 0; index < lengthDescriptor.value; index += 1) {
      const descriptor = descriptors[index];
      if (!descriptor || !("value" in descriptor) || typeof descriptor.value !== "string") {
        return null;
      }
      const name = descriptor.value;
      if (
        name.length === 0 ||
        name.length > MAX_DYNAMIC_DENY_HEADER_NAME_LENGTH ||
        !(apply(regexpTest, HEADER_NAME_PATTERN, [name]) as boolean)
      ) {
        return null;
      }
      setInsert(denylist, apply(stringToLowerCase, name, []) as string);
    }

    const keys = objectKeys(descriptors);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      if (key === "length" || isArrayIndexKey(key)) continue;
      return null;
    }
    return denylist;
  } catch {
    return null;
  }
}

function isArrayIndexKey(value: string): boolean {
  if (value === "0") return true;
  if (value.length === 0 || value[0] === "0") return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = apply(stringCharCodeAt, value, [index]) as number;
    if (code < 48 || code > 57) return false;
  }
  const numeric = apply(NativeNumber, undefined, [value]) as number;
  return numberIsSafeInteger(numeric) && numeric >= 0 && numeric < 2 ** 32 - 1;
}

/** Copy only application-owned headers across the project-code boundary. */
export function createApplicationRequestHeaders(
  headers: Headers,
  options: ApplicationRequestHeaderOptions = {},
): Headers {
  assertNativeHeaderProcessing();
  const dynamicDenyHeaders = normalizeDynamicDenyHeaders(options.denyHeaders);
  assertNativeHeaderProcessing();
  const applicationHeaders = new NativeHeaders();
  if (dynamicDenyHeaders === null) return applicationHeaders;

  apply(headersForEach, headers, [
    (value: string, name: string) => {
      const normalized = apply(stringToLowerCase, name, []) as string;
      if (
        !setContains(dynamicDenyHeaders, normalized) && !isInfrastructureOnlyRequestHeader(name)
      ) {
        apply(headersAppend, applicationHeaders, [name, value]);
      }
    },
  ]);
  return applicationHeaders;
}

/** Release an unread request branch without waiting for the paired body reader. */
export function cancelUnusedRequestBody(request: Request): void {
  const body = readRequestBody(request);
  if (body && !apply(streamLockedGetter, body, [])) {
    void apply(streamCancel, body, []).catch(() => {});
  }
}

/**
 * Application requests derived from a request the host admitted as local control.
 *
 * Detaching drops transport provenance, so a project route can no longer show that
 * its request came straight from the developer's machine. While a local-only host
 * surface needs that answer (the `veryfront dev` approval channel), the verdict on
 * the transport request is taken here, at the detach boundary, and carried to every
 * request derived from it. Project code cannot add to this set.
 */
const locallyAdmittedRequests = new NativeWeakSet<Request>();
let localAdmission: ((request: Request) => boolean) | undefined;

/**
 * @internal Carry the local-control verdict across {@link createApplicationRequest}
 * until the returned function is called.
 */
export function carryLocalAdmission(isAdmitted: (request: Request) => boolean): () => void {
  localAdmission = isAdmitted;
  return () => {
    if (localAdmission === isAdmitted) localAdmission = undefined;
  };
}

/**
 * @internal Record that `derived` was built by the host from `source`, so it inherits the
 * local-control verdict on `source`. For a request the host rebuilds itself, such as an agent
 * handoff from the isolated route worker.
 */
export function inheritLocalAdmission(source: Request, derived: Request): void {
  if (localAdmission && (wasAdmittedLocally(source) || localAdmission(source))) {
    apply(weakSetAdd, locallyAdmittedRequests, [derived]);
  }
}

/** @internal Whether `request` was derived from a request admitted as local control. */
export function wasAdmittedLocally(request: Request): boolean {
  return apply(weakSetHas, locallyAdmittedRequests, [request]) as boolean;
}

/**
 * Detach a Request before exposing it to project-controlled code.
 *
 * Cloning first preserves the host-owned request body for later framework
 * processing while giving project code an independent header list.
 */
export function createApplicationRequest(
  request: Request,
  options: ApplicationRequestOptions = {},
): Request {
  assertNativeHeaderProcessing();
  assertNativeRequestDefaults();
  const cloned = apply(requestClone, request, []) as Request;
  const headers = readRequestHeaders(cloned);
  const applicationHeaders = createApplicationRequestHeaders(headers, options);
  assertNativeHeaderProcessing();
  assertNativeRequestDefaults();
  let applicationRequest: Request;
  if (options.url === undefined) {
    applicationRequest = new NativeRequest(cloned, { headers: applicationHeaders });
    // Bun clones this intermediate body, whereas other runtimes transfer it.
    // Release the remaining unlocked branch so cancellation reaches the source.
    cancelUnusedRequestBody(cloned);
  } else {
    const init: RequestInit & { duplex: "half" } = {
      method: readRequestMethod(cloned),
      headers: applicationHeaders,
      body: readRequestBody(cloned),
      signal: readRequestSignal(cloned),
      duplex: "half",
    };
    applicationRequest = new NativeRequest(options.url, init);
  }
  inheritLocalAdmission(request, applicationRequest);
  return applicationRequest;
}
