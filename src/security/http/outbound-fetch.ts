import { resolveInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { primordialArraySet } from "#veryfront/platform/compat/primordials/array.ts";
import { allPrivatePromises, chainPrivatePromise } from "#veryfront/security/private-promise.ts";
/**
 * Host-owned outbound HTTP boundary.
 *
 * Tenant-controlled URLs must use this transport instead of calling the host
 * `fetch` directly. It reuses the DNS-pinned sandbox transport so validation
 * and connection establishment cannot be separated by a DNS-rebinding window.
 */

import { isHostHttpApiOrigin } from "#veryfront/config/host-api-base.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { resolveHostAddresses } from "#veryfront/platform/compat/dns.ts";
import {
  getHostBootEnv,
  getHostEnvExcludingEnvFile,
} from "#veryfront/platform/compat/process/env.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { fetchWithPinnedAddresses } from "#veryfront/platform/compat/http/pinned-fetch.ts";
import { createNativeRequestInit } from "#veryfront/platform/compat/http/native-request-init.ts";
import { isBun, isNode } from "#veryfront/platform/compat/runtime.ts";
import {
  guardedEgressFetch,
  isAllowlistablePrivateAddressEgressBlock,
  isInternalEgressOverrideEnabled,
  WORKER_INTERNAL_EGRESS_ALLOWED_HOSTS_ENV,
  WorkerEgressBlockedError,
} from "#veryfront/security/sandbox/worker-egress-guard.ts";
import type {
  ResolveWorkerHost,
  WorkerEgressFetch,
  WorkerEgressPinnedFetch,
  WorkerEgressRedirect,
} from "#veryfront/security/sandbox/worker-egress-types.ts";

export const HOST_INTERNAL_EGRESS_OVERRIDE_ENV = "VERYFRONT_HOST_ALLOW_INTERNAL_EGRESS";
export const HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV =
  "VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS";
/** Operator environment keys that select the Veryfront API endpoint for a local command. */
const OPERATOR_VERYFRONT_API_URL_ENV_KEYS = [
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
] as const;

const NODE_EXTRA_CA_CERTS_ENV = "NODE_EXTRA_CA_CERTS";
const MAX_EXTRA_CA_BYTES = 1024 * 1024;
const bunExtraCaFile = isBun ? getHostEnv(NODE_EXTRA_CA_CERTS_ENV)?.trim() : undefined;
let bunTrustedCaCertificates: Promise<readonly string[]> | undefined;

type BoundedFileReader = (path: string, byteLimit: number) => Promise<Uint8Array>;

export class OutboundRequestBlockedError extends Error {
  override name = "OutboundRequestBlockedError";
}

export interface GuardedOutboundFetchOptions {
  /** Additional operator-owned URL policy, applied to every redirect hop. */
  authorizeUrl?: (url: URL) => void | Promise<void>;
  /** Observe each redirect after its guarded destination request succeeds. */
  onRedirect?: (redirect: WorkerEgressRedirect) => void | Promise<void>;
  /** Synchronously recheck the host admission after asynchronous request preparation. */
  assertBeforeSend?: () => void;
  /** Host-only observer called once the transport dispatches a request. */
  onRequestDispatched?: () => void;
}

/** Host-owned transport primitives used after outbound policy validation. */
export interface OutboundFetchTransport {
  fetch: WorkerEgressFetch;
  pinnedFetch?: WorkerEgressPinnedFetch;
  /**
   * Address resolver the egress guard pins against, defaulting to real DNS.
   *
   * The guard resolves the destination host before it reaches `fetch` or
   * `pinnedFetch`, so a transport that never opens a socket still triggers a
   * live lookup unless it supplies this too. Hosted API requests can resolve
   * the gateway Service while keeping the original HTTPS origin.
   */
  resolveHost?: ResolveWorkerHost;
}

type TrustedHostTransport = OutboundFetchTransport & {
  allowedResolvedAddressesForTests?: readonly string[];
};

/** Explicit host transport boundary used by runtime composition and tests. */
export interface OutboundFetchBoundary {
  guardedFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
    options?: GuardedOutboundFetchOptions,
  ): Promise<Response>;
  createOriginBoundFetch(baseUrl: string): typeof fetch;
}

// Capture the host transport before tenant code can replace globalThis.fetch.
const capturedHostFetch = globalThis.fetch.bind(globalThis);
// Captured like capturedHostFetch: origin-bound provider transports read URL/Request properties on every credentialed request.
const NativeURL = URL;
const NativeRequest = Request;
const NativeResponse = Response;
const NativeHeaders = Headers;
const NativeReadableStream = ReadableStream;
const IntrinsicReflectApply = Reflect.apply;
const nativeHasInstance = Function.prototype[Symbol.hasInstance];
const HeadersGet = NativeHeaders.prototype.get;
const ReadableStreamCancel = NativeReadableStream.prototype.cancel;
const ReadableStreamGetReader = NativeReadableStream.prototype.getReader;
const ResponseBodyGet = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "body")?.get;
const ResponseHeadersGet = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "headers")
  ?.get;
const ResponseOkGet = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "ok")?.get;
const ResponseStatusGet = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "status")?.get;
const ResponseStatusTextGet = Object.getOwnPropertyDescriptor(
  NativeResponse.prototype,
  "statusText",
)
  ?.get;
const URLProtocolGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "protocol")?.get;
const URLUsernameGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "username")?.get;
const URLPasswordGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "password")?.get;
const URLOriginGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "origin")?.get;
const URLHrefGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "href")?.get;
const URLPathnameGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "pathname")?.get;
const URLHostnameGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "hostname")?.get;
const URLSearchGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "search")?.get;
const URLHashGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "hash")?.get;
const RequestUrlGet = resolveInheritedGetter(NativeRequest.prototype, "url");
const StringPrototypeIndexOf = String.prototype.indexOf;
const StringPrototypeSlice = String.prototype.slice;
const StringPrototypeTrim = String.prototype.trim;
const StringPrototypeEndsWith = String.prototype.endsWith;
const NativeSet = Set;
const ObjectCreate = Object.create;
const SetPrototypeAdd = NativeSet.prototype.add;
const SetPrototypeHas = NativeSet.prototype.has;
const ObjectDefineProperty = Object.defineProperty;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectGetPrototypeOf = Object.getPrototypeOf;

// Prototype chains a transport-created Response or body stream resolves through,
// captured while every link is still an ordinary object.
function captureSettlementChain(
  prototype: typeof NativeResponse.prototype | typeof NativeReadableStream.prototype,
): readonly object[] {
  const chain: object[] = [];
  let current: object | null = prototype;
  while (current !== null) {
    IntrinsicReflectApply(ObjectDefineProperty, Object, [
      chain,
      chain.length,
      createValueDescriptor(current, true),
    ]);
    current = IntrinsicReflectApply(ObjectGetPrototypeOf, Object, [current]) as object | null;
  }
  return chain;
}

const SETTLEMENT_HOOK_BLOCKED_MESSAGE = "Download blocked: response settlement is not host-owned";
const responseSettlementChain = captureSettlementChain(NativeResponse.prototype);
const bodySettlementChain = captureSettlementChain(NativeReadableStream.prototype);

function hasSettlementHook(chain: readonly object[]): boolean {
  for (let index = 0; index < chain.length; index++) {
    const link = chain[index]!;
    if (
      IntrinsicReflectApply(ObjectGetOwnPropertyDescriptor, Object, [link, "then"]) !== undefined
    ) {
      return true;
    }
    const parent = IntrinsicReflectApply(ObjectGetPrototypeOf, Object, [link]);
    if (parent !== (index + 1 < chain.length ? chain[index + 1] : null)) return true;
  }
  return false;
}

/**
 * A transport resolves its promise with a native Response before the host can
 * seal it, and promise resolution reads `then` through the prototype chain.
 * Refuse authenticated downloads while that chain carries a `then` member or
 * has been re-parented.
 */
function assertNoResponseSettlementHook(): void {
  if (hasSettlementHook(responseSettlementChain) || hasSettlementHook(bodySettlementChain)) {
    throw new OutboundRequestBlockedError(SETTLEMENT_HOOK_BLOCKED_MESSAGE);
  }
}

function createValueDescriptor<T>(
  value: T,
  enumerable: boolean,
  writable = true,
): PropertyDescriptor {
  const descriptor = IntrinsicReflectApply(ObjectCreate, Object, [null]) as PropertyDescriptor;
  descriptor.configurable = true;
  descriptor.enumerable = enumerable;
  descriptor.value = value;
  descriptor.writable = writable;
  return descriptor;
}

// Indexed assignment (parts[parts.length] = ...) still isn't safe: with no own
// property at that index yet, [[Set]] walks the prototype chain and invokes an
// inherited accessor there instead of creating an own property. Object.defineProperty
// uses [[DefineOwnProperty]], which never consults the prototype chain.
function appendEntry(parts: string[], value: string): void {
  IntrinsicReflectApply(ObjectDefineProperty, Object, [
    parts,
    parts.length,
    createValueDescriptor(value, true),
  ]);
}

// String.prototype.split(sep) looks up sep[Symbol.split] even for a string
// literal separator (it boxes the primitive to do so), so a captured .split
// reference is still steerable by a same-realm String.prototype[Symbol.split].
// indexOf/slice take no such detour.
function splitOnCommas(value: string): string[] {
  const parts: string[] = [];
  let start = 0;
  while (true) {
    const commaIndex = IntrinsicReflectApply(StringPrototypeIndexOf, value, [
      ",",
      start,
    ]) as number;
    if (commaIndex === -1) {
      appendEntry(parts, IntrinsicReflectApply(StringPrototypeSlice, value, [start]) as string);
      return parts;
    }
    appendEntry(
      parts,
      IntrinsicReflectApply(StringPrototypeSlice, value, [start, commaIndex]) as string,
    );
    start = commaIndex + 1;
  }
}

function readNativeURLString<T>(target: T, getter: ((this: T) => unknown) | undefined): string {
  if (!getter) {
    throw new TypeError("URL/Request accessors are unavailable");
  }
  return IntrinsicReflectApply(getter, target, []) as string;
}

/** @internal Exported for boundary tests. */
export function __bindHostResponseAccessorsForTests(response: Response): Response {
  return bindHostResponseAccessors(response);
}

/**
 * Pin a host-owned response's body, headers, ok, status and statusText as own
 * properties read through the native getters now, so later changes project
 * code makes to Response.prototype cannot hide or rewrite them.
 */
export function bindHostResponseAccessors(response: Response): Response {
  // Promise resolution reads then before returning the authenticated response.
  IntrinsicReflectApply(ObjectDefineProperty, Object, [
    response,
    "then",
    createValueDescriptor(undefined, false, false),
  ]);
  const bodyGet = ResponseBodyGet;
  const headersGet = ResponseHeadersGet;
  const okGet = ResponseOkGet;
  const statusGet = ResponseStatusGet;
  const statusTextGet = ResponseStatusTextGet;
  if (!bodyGet || !headersGet || !okGet || !statusGet || !statusTextGet) {
    throw new TypeError("Response accessors are unavailable");
  }
  const body = IntrinsicReflectApply(bodyGet, response, []) as
    | ReadableStream<Uint8Array>
    | null;
  const headers = IntrinsicReflectApply(headersGet, response, []) as Headers;
  const ok = IntrinsicReflectApply(okGet, response, []) as boolean;
  const status = IntrinsicReflectApply(statusGet, response, []) as number;
  const statusText = IntrinsicReflectApply(statusTextGet, response, []) as string;
  IntrinsicReflectApply(ObjectDefineProperty, Object, [
    headers,
    "get",
    createValueDescriptor(function (this: Headers, name: string): string | null {
      return IntrinsicReflectApply(HeadersGet, this, [name]) as string | null;
    }, false),
  ]);
  if (body !== null) {
    // getStream returns this body through an async promise settlement boundary.
    IntrinsicReflectApply(ObjectDefineProperty, Object, [
      body,
      "then",
      createValueDescriptor(undefined, false, false),
    ]);
    IntrinsicReflectApply(ObjectDefineProperty, Object, [
      body,
      "cancel",
      createValueDescriptor(
        function (this: ReadableStream<Uint8Array>, reason?: unknown): Promise<void> {
          return IntrinsicReflectApply(ReadableStreamCancel, this, [reason]) as Promise<void>;
        },
        false,
      ),
    ]);
    IntrinsicReflectApply(ObjectDefineProperty, Object, [
      body,
      "getReader",
      createValueDescriptor(function (
        this: ReadableStream<Uint8Array>,
        options?: ReadableStreamGetReaderOptions,
      ): ReadableStreamReader<Uint8Array> {
        return IntrinsicReflectApply(ReadableStreamGetReader, this, [
          options,
        ]) as ReadableStreamReader<Uint8Array>;
      }, false),
    ]);
  }
  IntrinsicReflectApply(ObjectDefineProperty, Object, [
    response,
    "body",
    createValueDescriptor(body, true),
  ]);
  IntrinsicReflectApply(ObjectDefineProperty, Object, [
    response,
    "headers",
    createValueDescriptor(headers, true),
  ]);
  IntrinsicReflectApply(ObjectDefineProperty, Object, [
    response,
    "ok",
    createValueDescriptor(ok, true),
  ]);
  IntrinsicReflectApply(ObjectDefineProperty, Object, [
    response,
    "status",
    createValueDescriptor(status, true),
  ]);
  IntrinsicReflectApply(ObjectDefineProperty, Object, [
    response,
    "statusText",
    createValueDescriptor(statusText, true),
  ]);
  return response;
}

// Runs the un-replaceable %Function.prototype%[Symbol.hasInstance] against the
// captured constructor, so a redefined global's own hasInstance is never invoked.
function isNativeInstance(value: unknown, ctor: typeof NativeURL | typeof NativeRequest): boolean {
  return IntrinsicReflectApply(nativeHasInstance, ctor, [value]) as boolean;
}
let outboundFetchTransportForTests: Readonly<TrustedHostTransport> | undefined;

function getTrustedHostTransport(): TrustedHostTransport {
  if (outboundFetchTransportForTests !== undefined) {
    return outboundFetchTransportForTests;
  }

  // Node consumes NODE_EXTRA_CA_CERTS when the process starts. Bun does not,
  // so supply the same host-owned trust extension to the already address-
  // pinned Node-compatible transport. Deno uses its pinned SOCKS client and
  // consumes --cert or DENO_CERT at process startup.
  if (bunExtraCaFile) {
    return {
      fetch: capturedHostFetch,
      async pinnedFetch(url, addresses, init, _tls, onRequestDispatched, assertBeforeSend) {
        return await fetchWithPinnedAddresses(
          url,
          addresses,
          init,
          {
            trustedCaCertificates: await loadBunTrustedCaCertificates(),
          },
          onRequestDispatched,
          assertBeforeSend,
        );
      },
    };
  }
  return { fetch: capturedHostFetch };
}

async function loadBunTrustedCaCertificates(): Promise<readonly string[]> {
  if (!bunExtraCaFile) return [];
  return await (bunTrustedCaCertificates ??= (async () => {
    const fileSystem = createFileSystem();
    const readBounded = fileSystem.readFileBytesWithinLimit;
    if (!readBounded) {
      throw new Error("Bun cannot read NODE_EXTRA_CA_CERTS safely in this runtime.");
    }

    const { rootCertificates } = await import("node:tls");
    return await loadTrustedCaCertificates(
      bunExtraCaFile,
      rootCertificates,
      readBounded.bind(fileSystem),
    );
  })());
}

/** @internal Exported for boundary tests. */
export async function loadTrustedCaCertificates(
  filePath: string,
  defaultRoots: readonly string[],
  readFileWithinLimit: BoundedFileReader,
): Promise<readonly string[]> {
  let bytes: Uint8Array;
  try {
    bytes = await readFileWithinLimit(filePath, MAX_EXTRA_CA_BYTES);
  } catch {
    throw new Error("Bun could not read NODE_EXTRA_CA_CERTS.");
  }
  const extraCa = new TextDecoder().decode(bytes);
  if (!extraCa.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error("NODE_EXTRA_CA_CERTS must contain PEM certificates.");
  }
  return Object.freeze([...defaultRoots, extraCa]);
}

async function fetchWithHostTransport(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  options: GuardedOutboundFetchOptions,
  transport: TrustedHostTransport,
  allowInternalEgress: boolean,
): Promise<Response> {
  return await guardedEgressFetch(input, init, {
    fetchImpl: transport.fetch,
    pinnedFetch: transport.pinnedFetch,
    authorizeUrl: async (url) => {
      const protocol = readNativeURLString(url, URLProtocolGet);
      if (protocol !== "http:" && protocol !== "https:") {
        throw new OutboundRequestBlockedError(
          `Outbound request blocked: unsupported URL scheme ${protocol}`,
        );
      }
      if (
        readNativeURLString(url, URLUsernameGet).length > 0 ||
        readNativeURLString(url, URLPasswordGet).length > 0
      ) {
        throw new OutboundRequestBlockedError(
          "Outbound request blocked: URL credentials are not allowed",
        );
      }
      await options.authorizeUrl?.(url);
    },
    onRedirect: options.onRedirect,
    onRequestDispatched: options.onRequestDispatched,
    assertBeforeSend: options.assertBeforeSend,
    allowedResolvedAddressesForTests: transport.allowedResolvedAddressesForTests,
    options: {
      allowInternalEgress: allowInternalEgress ||
        isHostInternalEgressOverrideEnabled(),
      resolveHost: transport.resolveHost,
    },
  });
}

// Routed entirely through intrinsics captured at module load, so tenant code sharing this
// realm cannot poison the allowlist by replacing String/Set/URL prototype methods.
function parseAllowedInternalProviderOrigins(value: string | undefined): ReadonlySet<string> {
  if (typeof value !== "string") return new NativeSet<string>();
  const trimmedValue = IntrinsicReflectApply(StringPrototypeTrim, value, []) as string;
  if (!trimmedValue) return new NativeSet<string>();

  const origins = new NativeSet<string>();
  const entries = splitOnCommas(value);
  // Indexed, not for...of: a replaced Array.prototype[Symbol.iterator] would
  // otherwise run despite every other intrinsic here being captured.
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const trimmedEntry = IntrinsicReflectApply(StringPrototypeTrim, entry, []) as string;
    let url: URL;
    try {
      url = new NativeURL(trimmedEntry);
    } catch {
      throw new TypeError(
        `${HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV} must contain comma-separated HTTP origins`,
      );
    }
    if (
      (readNativeURLString(url, URLProtocolGet) !== "http:" &&
        readNativeURLString(url, URLProtocolGet) !== "https:") ||
      readNativeURLString(url, URLUsernameGet).length > 0 ||
      readNativeURLString(url, URLPasswordGet).length > 0 ||
      readNativeURLString(url, URLPathnameGet) !== "/" ||
      readNativeURLString(url, URLSearchGet).length > 0 ||
      readNativeURLString(url, URLHashGet).length > 0
    ) {
      throw new TypeError(
        `${HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV} entries must be HTTP origins without paths, credentials, query strings, or fragments`,
      );
    }
    IntrinsicReflectApply(SetPrototypeAdd, origins, [readNativeURLString(url, URLOriginGet)]);
  }
  return origins;
}

/**
 * Whether the host-wide internal egress override ({@link HOST_INTERNAL_EGRESS_OVERRIDE_ENV})
 * is on. Only the real host process environment counts: a value the env loader
 * copied from a project `.env` file is ignored, so a cloned repository cannot
 * lift the SSRF ceiling. Every consumer of this gate must read it here so the
 * outbound fetch layer and bootstrap validation never disagree.
 */
export function isHostInternalEgressOverrideEnabled(): boolean {
  return isInternalEgressOverrideEnabled(
    getHostEnvExcludingEnvFile(HOST_INTERNAL_EGRESS_OVERRIDE_ENV),
  );
}

/** Whether `base.origin` is on the host-owned internal-provider allowlist ({@link HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV}). */
export function isHostAllowedInternalProviderOrigin(base: URL): boolean {
  const allowedOrigins = parseAllowedInternalProviderOrigins(
    getHostEnvExcludingEnvFile(HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV),
  );
  return IntrinsicReflectApply(SetPrototypeHas, allowedOrigins, [
    readNativeURLString(base, URLOriginGet),
  ]) as boolean;
}

function snapshotOutboundFetchTransport(
  transport: OutboundFetchTransport,
): Readonly<OutboundFetchTransport> {
  if (typeof transport.fetch !== "function") {
    throw new TypeError("Outbound transport fetch must be a function");
  }
  if (transport.pinnedFetch !== undefined && typeof transport.pinnedFetch !== "function") {
    throw new TypeError("Outbound pinned transport must be a function");
  }
  if (transport.resolveHost !== undefined && typeof transport.resolveHost !== "function") {
    throw new TypeError("Outbound transport host resolver must be a function");
  }
  return Object.freeze({
    fetch: transport.fetch,
    pinnedFetch: transport.pinnedFetch,
    resolveHost: transport.resolveHost,
  });
}

/**
 * The fix for a hostname whose DNS answer is private. Staging, VPN, and
 * self-hosted APIs resolve that way legitimately; only the operator can vouch
 * for one, so the hint names the host-environment allowlist rather than a
 * project setting.
 */
const PRIVATE_DNS_ANSWER_HINT =
  `The host resolves to a private network address. If you trust this host, add it to ${WORKER_INTERNAL_EGRESS_ALLOWED_HOSTS_ENV} (comma-separated hostnames) in the environment that starts this process.`;

/**
 * The same fix for an origin-bound transport. It names the origin-scoped
 * allowlist, because the worker host list would also open every port on the
 * hostname to project workers.
 */
function privateDnsAnswerOriginHint(origin: string): string {
  return `The host resolves to a private network address. If you trust this origin, add ${origin} to ${HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS_ENV} (comma-separated origins) in the environment that starts this process.`;
}

async function fetchWithBoundaryErrors(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  options: GuardedOutboundFetchOptions,
  transport: OutboundFetchTransport,
  allowInternalEgress = false,
  privateDnsAnswerHint = PRIVATE_DNS_ANSWER_HINT,
): Promise<Response> {
  try {
    return await fetchWithHostTransport(
      input,
      init,
      options,
      transport,
      allowInternalEgress,
    );
  } catch (error) {
    if (error instanceof WorkerEgressBlockedError) {
      const message = error.message.replace(/^Worker\s+/u, "Outbound ");
      throw new OutboundRequestBlockedError(
        isAllowlistablePrivateAddressEgressBlock(error)
          ? `${message}${
            IntrinsicReflectApply(StringPrototypeEndsWith, message, ["."]) ? "" : "."
          } ${privateDnsAnswerHint}`
          : message,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * Veryfront API origins the operator selected for this local command, sealed by
 * {@link trustOperatorConfiguredVeryfrontApiOrigins}. `undefined` means the
 * process never opted in, which is the state of every hosted runtime.
 */
let operatorVeryfrontApiOrigins: ReadonlySet<string> | undefined;

/** @internal Read the origin of a host-configured API URL using the captured URL primitives. */
export function parseOperatorVeryfrontApiOrigin(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmedValue = IntrinsicReflectApply(StringPrototypeTrim, value, []) as string;
  if (!trimmedValue) return undefined;
  let url: URL;
  try {
    url = new NativeURL(trimmedValue);
  } catch {
    return undefined;
  }
  const protocol = readNativeURLString(url, URLProtocolGet);
  if (
    (protocol !== "http:" && protocol !== "https:") ||
    readNativeURLString(url, URLUsernameGet).length > 0 ||
    readNativeURLString(url, URLPasswordGet).length > 0
  ) {
    return undefined;
  }
  return readNativeURLString(url, URLOriginGet);
}

/**
 * Trust the Veryfront API origin the operator exported for this local command
 * to resolve to a private address.
 *
 * Staging, VPN, and self-hosted Veryfront APIs legitimately resolve to private
 * addresses, which the egress guard otherwise rejects as request forgery. Only
 * `VERYFRONT_API_URL` and `VERYFRONT_API_BASE_URL` from the process environment
 * (the shell or CI job) count: values copied from a project `.env` file are
 * repository-steered and are ignored, as are `veryfront.json` endpoints, scoped
 * request contexts, and URLs returned by a server.
 *
 * The first call seals the set, so later environment writes, including writes
 * by project code loaded afterwards, cannot add an origin. Only
 * {@link createVeryfrontApiOriginBoundOutboundFetch} consults it; every other
 * outbound transport keeps the private-address block.
 *
 * @internal Call once from a local CLI command entry point, after env loading
 * and before project code is loaded. Hosted runtimes and `veryfront serve` must
 * never call it: there `VERYFRONT_API_URL` names a cluster-internal service.
 */
export function trustOperatorConfiguredVeryfrontApiOrigins(): void {
  if (operatorVeryfrontApiOrigins !== undefined) return;
  const origins = new NativeSet<string>();
  for (let i = 0; i < OPERATOR_VERYFRONT_API_URL_ENV_KEYS.length; i++) {
    const origin = parseOperatorVeryfrontApiOrigin(
      getHostEnvExcludingEnvFile(OPERATOR_VERYFRONT_API_URL_ENV_KEYS[i]!),
    );
    if (origin !== undefined) IntrinsicReflectApply(SetPrototypeAdd, origins, [origin]);
  }
  operatorVeryfrontApiOrigins = origins;
}

/** @internal Forget the sealed operator origins so a test can seal them again. */
export function __resetOperatorVeryfrontApiOriginsForTests(): void {
  operatorVeryfrontApiOrigins = undefined;
}

function isOperatorVeryfrontApiOrigin(origin: string): boolean {
  return operatorVeryfrontApiOrigins !== undefined &&
    IntrinsicReflectApply(SetPrototypeHas, operatorVeryfrontApiOrigins, [origin]) as boolean;
}

function createOriginBoundFetchWithTransport(
  baseUrl: string,
  transport: OutboundFetchTransport,
  allowHostInternalEgress = false,
  allowOperatorVeryfrontApiOrigin = false,
  onRequestDispatched?: () => void,
  retainTransportSettlement = false,
  assertBeforeSend?: () => void,
): typeof fetch {
  const base = new NativeURL(baseUrl);
  const baseProtocol = readNativeURLString(base, URLProtocolGet);
  if (baseProtocol !== "http:" && baseProtocol !== "https:") {
    throw new TypeError("Provider base URL must use http: or https:");
  }
  if (readNativeURLString(base, URLUsernameGet) || readNativeURLString(base, URLPasswordGet)) {
    throw new TypeError("Provider base URL must not include credentials");
  }
  const baseOrigin = readNativeURLString(base, URLOriginGet);
  const allowInternalEgress = allowHostInternalEgress ||
    (allowOperatorVeryfrontApiOrigin &&
      (isOperatorVeryfrontApiOrigin(baseOrigin) || isHostHttpApiOrigin(baseUrl))) ||
    isHostAllowedInternalProviderOrigin(base);
  // A primitive, not the URL object: passing `base` itself as the second URL()
  // argument would coerce it through a possibly-replaced URL.prototype.toString.
  const baseHref = readNativeURLString(base, URLHrefGet);

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const isRequestInput = isNativeInstance(input, NativeRequest);
    const raw = isRequestInput
      ? readNativeURLString(input as Request, RequestUrlGet)
      : isNativeInstance(input, NativeURL)
      ? readNativeURLString(input as URL, URLHrefGet)
      : input as string;
    const target = new NativeURL(raw, baseHref);
    // Keep a Request input intact so provider SDKs do not lose its method,
    // headers, body, signal, or other request-level semantics at this boundary.
    const guardedInput: RequestInfo | URL = isRequestInput ? (input as Request) : target;
    const operations: Promise<void>[] = [];
    const track = (
      operation: Promise<Response>,
      signal?: AbortSignal | null,
    ): Promise<Response> => {
      const settled = chainPrivatePromise(operation, (response) => {
        if (hasSettlementHook(responseSettlementChain) || hasSettlementHook(bodySettlementChain)) {
          // A hook installed while the request was in flight: withhold the content.
          const body = ResponseBodyGet
            ? IntrinsicReflectApply(ResponseBodyGet, response, []) as ReadableStream | null
            : null;
          const refuse = (): never => {
            throw new OutboundRequestBlockedError(SETTLEMENT_HOOK_BLOCKED_MESSAGE);
          };
          return body === null ? refuse() : chainPrivatePromise(
            IntrinsicReflectApply(ReadableStreamCancel, body, []) as Promise<void>,
            refuse,
            refuse,
          );
        }
        const boundResponse = bindHostResponseAccessors(response);
        if (signal?.aborted && boundResponse.body) {
          return chainPrivatePromise(
            boundResponse.body.cancel(),
            () => boundResponse,
            () => boundResponse,
          );
        }
        return boundResponse;
      });
      primordialArraySet(
        operations,
        operations.length,
        chainPrivatePromise(settled, () => undefined, () => undefined),
      );
      return settled;
    };
    // Authenticated downloads must seal the native Response before promise
    // resolution. Plain fetch cannot guarantee that after a mid-flight
    // prototype change, so retained settlement uses the sealing transport.
    const pinnedFetch = transport.pinnedFetch ??
      ((retainTransportSettlement || isNode || isBun) ? fetchWithPinnedAddresses : undefined);
    const requestTransport = retainTransportSettlement
      ? {
        ...transport,
        fetch: ((fetchInput: RequestInfo | URL, fetchInit?: RequestInit) => {
          // Same turn as the dispatch: nothing runs between this check and the transport call.
          assertNoResponseSettlementHook();
          return track(transport.fetch(fetchInput, fetchInit), fetchInit?.signal);
        }) as typeof transport.fetch,
        ...(pinnedFetch
          ? {
            pinnedFetch: ((url, addresses, requestInit, tls, dispatched) => {
              assertNoResponseSettlementHook();
              return track(
                pinnedFetch(url, addresses, requestInit, tls, dispatched),
                requestInit.signal,
              );
            }) as WorkerEgressPinnedFetch,
          }
          : {}),
      }
      : transport;
    try {
      return await fetchWithBoundaryErrors(
        guardedInput,
        createNativeRequestInit(init, { redirect: "error" }),
        {
          onRequestDispatched,
          assertBeforeSend,
          authorizeUrl(url) {
            if (readNativeURLString(url, URLOriginGet) !== baseOrigin) {
              throw new OutboundRequestBlockedError(
                "Provider request blocked: destination origin is not authorized",
              );
            }
          },
        },
        requestTransport,
        allowInternalEgress,
        privateDnsAnswerOriginHint(baseOrigin),
      );
    } finally {
      // Aborting the guard does not prove a non-cooperative transport has stopped.
      // Keep the download pending until every started host transport settles.
      if (retainTransportSettlement) await allPrivatePromises(operations);
    }
  };
}

/**
 * Create an outbound boundary from explicit host-owned transport primitives.
 *
 * @internal Runtime composition and deterministic tests use this seam. The
 * default exports below never source their production transport from it.
 */
export function createOutboundFetchBoundary(
  transport: OutboundFetchTransport,
): OutboundFetchBoundary {
  const captured = snapshotOutboundFetchTransport(transport);
  return Object.freeze({
    guardedFetch(
      input: RequestInfo | URL,
      init?: RequestInit,
      options: GuardedOutboundFetchOptions = {},
    ): Promise<Response> {
      return fetchWithBoundaryErrors(input, init, options, captured);
    },
    createOriginBoundFetch(baseUrl: string): typeof fetch {
      return createOriginBoundFetchWithTransport(baseUrl, captured);
    },
  });
}

/**
 * Point the host transport at `transport` until the returned function is called.
 *
 * For suites that install a stub in `beforeEach` and tear it down in
 * `afterEach`, where there is no single callback to scope. Prefer
 * `__runWithOutboundFetchTransportForTests` when there is one -- it cannot be
 * left installed by an early return.
 */
/**
 * Route outbound requests through the captured host `fetch` without address
 * pinning, for the duration of a test process.
 *
 * Deno's pinned path uses its SOCKS client, which holds a connection open past
 * the end of a test and trips the resource sanitiser. Tests that genuinely
 * reach the network want the plain transport; production never does. Installed
 * once from `src/testing/preload.ts`, where it is visible, rather than inferred
 * from an environment variable inside this module.
 *
 * This is not a stub: it is the real host `fetch`, captured before tenant code
 * could replace it, so it cannot silently honour an ambient
 * `globalThis.fetch` assignment the way the old `DENO_TESTING` branch did.
 */
export function __installUnpinnedHostTransportForTests(): () => void {
  return __installOutboundFetchTransportForTests({
    fetch: capturedHostFetch,
    pinnedFetch: (url, _addresses, init) => capturedHostFetch(url, init),
  });
}

/** Return the host fetch captured before test or tenant code can replace it. */
export function __getCapturedHostFetchForTests(): typeof globalThis.fetch {
  return capturedHostFetch;
}

export function __installOutboundFetchTransportForTests(
  transport: OutboundFetchTransport,
  options: { allowedResolvedAddresses?: readonly string[] } = {},
): () => void {
  const previous = outboundFetchTransportForTests;
  outboundFetchTransportForTests = Object.freeze({
    ...snapshotOutboundFetchTransport(transport),
    allowedResolvedAddressesForTests: options.allowedResolvedAddresses === undefined
      ? undefined
      : Object.freeze([...options.allowedResolvedAddresses]),
  });
  return () => {
    outboundFetchTransportForTests = previous;
  };
}

export async function __runWithOutboundFetchTransportForTests<T>(
  transport: OutboundFetchTransport,
  fn: () => Promise<T>,
  options: { allowedResolvedAddresses?: readonly string[] } = {},
): Promise<T> {
  const restore = __installOutboundFetchTransportForTests(transport, options);
  try {
    return await fn();
  } finally {
    restore();
  }
}

/**
 * Fetch an HTTP resource through the host egress ceiling.
 *
 * Internal destinations are denied by default. Only the host process can
 * enable the explicit override; project environment overlays cannot change
 * `getHostEnv()`.
 */
/**
 * The host transport's fetch, captured before project code loaded (a test
 * transport when one is installed), with no egress policy of its own. For
 * credential-bearing callers that already target a configured origin and
 * must not go through a global `fetch` project code could replace.
 *
 * @internal
 */
export function trustedHostFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return getTrustedHostTransport().fetch(input, init);
}

export async function guardedOutboundFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  options: GuardedOutboundFetchOptions = {},
): Promise<Response> {
  return await fetchWithBoundaryErrors(input, init, options, getTrustedHostTransport());
}

/**
 * @internal Start CPU work once the Node upload has flushed. Other transports
 * retain their existing dispatch signal. Usage observers still see commitment
 * to send, even if a connection subsequently fails.
 */
export function guardedOutboundFetchWithUploadObserver(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  ready: () => void,
): Promise<Response> {
  const transport = getTrustedHostTransport();
  if (!isNode || (transport.pinnedFetch && transport.pinnedFetch !== fetchWithPinnedAddresses)) {
    return fetchWithBoundaryErrors(input, init, { onRequestDispatched: ready }, transport);
  }
  return fetchWithBoundaryErrors(input, init, {}, {
    ...transport,
    pinnedFetch: (url, addresses, request, tls, dispatched, assertBeforeSend) =>
      fetchWithPinnedAddresses(url, addresses, request, tls, dispatched, assertBeforeSend, ready),
  });
}

/**
 * Fetch a caller-validated HTTP loopback development endpoint.
 *
 * This is deliberately not a flag on `guardedOutboundFetch`: generic callers
 * cannot self-authorize internal egress by adding an untyped option. The helper
 * admits only exact HTTP loopback URLs and applies the same restriction to
 * every redirect hop before it enables the host egress override.
 *
 * @internal Application-auth development loopback support only.
 */
export async function guardedExactHttpLoopbackOutboundFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  options: GuardedOutboundFetchOptions = {},
): Promise<Response> {
  const target = requestUrl(input);
  requireExactHttpLoopbackUrl(target);
  return await fetchWithBoundaryErrors(
    input,
    init,
    {
      authorizeUrl: async (url) => {
        requireExactHttpLoopbackUrl(url);
        await options.authorizeUrl?.(url);
      },
      onRedirect: options.onRedirect,
      onRequestDispatched: options.onRequestDispatched,
      assertBeforeSend: options.assertBeforeSend,
    },
    getTrustedHostTransport(),
    true,
  );
}

/**
 * Create a credential-safe provider transport bound to one configured origin.
 * Redirects are rejected rather than followed so provider-specific credential
 * headers (for example `x-api-key`) never cross an origin boundary.
 */
export function createOriginBoundOutboundFetch(baseUrl: string): typeof fetch {
  return createOriginBoundFetchWithTransport(baseUrl, getTrustedHostTransport());
}

// The pinned resolver queries DNS directly, so a hosts-file alias cannot steer
// inference. Change only the lookup for the exact HTTPS API configured at boot.
// The guard still checks the answers against the original host and the pinned
// connection still uses that host for TLS and HTTP.
function veryfrontApiTransport(baseUrl: string): TrustedHostTransport {
  const transport = getTrustedHostTransport();
  const configuredGateway = getHostBootEnv("VERYFRONT_API_GATEWAY_DNS_NAME");
  if (!configuredGateway) return transport;
  const gateway = IntrinsicReflectApply(StringPrototypeTrim, configuredGateway, []) as string;
  if (!gateway) return transport;
  const base = new NativeURL(baseUrl);
  if (
    readNativeURLString(base, URLProtocolGet) !== "https:" ||
    readNativeURLString(base, URLOriginGet) !==
      parseOperatorVeryfrontApiOrigin(getHostBootEnv("VERYFRONT_API_BASE_URL"))
  ) return transport;

  const apiHost = readNativeURLString(base, URLHostnameGet);
  const resolve = transport.resolveHost ?? resolveHostAddresses;
  return {
    ...transport,
    resolveHost: (host) => resolve(host === apiHost ? gateway : host),
  };
}

/**
 * Create a credential-safe transport for the Veryfront API at `baseUrl`.
 *
 * Behaves like {@link createOriginBoundOutboundFetch}, except that the origin
 * may resolve to a private address when it exactly matches an origin sealed by
 * {@link trustOperatorConfiguredVeryfrontApiOrigins}. Redirects stay rejected
 * and every other destination origin stays unauthorized.
 *
 * @internal Veryfront Cloud gateway and billing requests only.
 */
export function createVeryfrontApiOriginBoundOutboundFetch(
  baseUrl: string,
  onRequestDispatched?: () => void,
  assertBeforeSend?: () => void,
): typeof fetch {
  return createOriginBoundFetchWithTransport(
    baseUrl,
    veryfrontApiTransport(baseUrl),
    false,
    true,
    onRequestDispatched,
    false,
    assertBeforeSend,
  );
}

/** Authenticated API download boundary. Retains actual transport settlement after cancellation. */
export function createVeryfrontApiDownloadOutboundFetch(baseUrl: string): typeof fetch {
  return createOriginBoundFetchWithTransport(
    baseUrl,
    veryfrontApiTransport(baseUrl),
    false,
    true,
    undefined,
    true,
  );
}

/** @internal Bind a host-selected sandbox runtime origin while allowing private service DNS. */
export function createHostInternalOriginBoundOutboundFetch(baseUrl: string): typeof fetch {
  return createOriginBoundFetchWithTransport(baseUrl, getTrustedHostTransport(), true);
}

function requestUrl(input: RequestInfo | URL): URL {
  if (isNativeInstance(input, NativeRequest)) {
    return new NativeURL(readNativeURLString(input as Request, RequestUrlGet));
  }
  if (isNativeInstance(input, NativeURL)) return input as URL;
  return new NativeURL(input as string);
}

function requireExactHttpLoopbackUrl(url: URL): void {
  if (
    readNativeURLString(url, URLProtocolGet) !== "http:" ||
    !isExactLoopbackHostname(readNativeURLString(url, URLHostnameGet))
  ) {
    throw new OutboundRequestBlockedError(
      "Outbound loopback request requires an exact HTTP loopback host",
    );
  }
}

function isExactLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" ||
    hostname === "[::1]";
}
