import { resolveInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
/**
 * Worker network egress guard.
 *
 * Project workers need outbound network access for public API calls, but user
 * code must not reach host-internal networks or cloud metadata endpoints.
 *
 * Self-hosted deployments can open narrow exceptions:
 *
 * - `VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS` (or the `allowedInternalHosts`
 *   option, which takes precedence) holds a comma-separated list of DNS
 *   hostnames that may resolve to internal addresses. Entries and the
 *   requested host are both normalized (trimmed, lowercased, IPv6 brackets
 *   stripped) before an exact-match comparison; only the listed hosts bypass
 *   the guard. IP literals and localhost names are ignored on the allowlist
 *   and never bypass the guard through it.
 * - `VERYFRONT_WORKER_ALLOW_INTERNAL_EGRESS` (or the `allowInternalEgress`
 *   option) disables internal-address blocking entirely and should be reserved
 *   for fully trusted self-hosted environments.
 *
 * @module security/sandbox/worker-egress-guard
 */

import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import {
  privateTextEndsWith,
  privateTextSlice,
  privateTextToLowerCase,
  privateTextTrim,
} from "#veryfront/security/private-text.ts";
import {
  addAbortSignalListenerOnce,
  getAbortSignalReason,
  isAbortSignalAborted,
  removeAbortSignalListener,
} from "#veryfront/platform/compat/abort-signal.ts";
import {
  chainPrivatePromise,
  createPrivateDeferred,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import { getHostBootEnv } from "#veryfront/platform/compat/process/env.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { DnsPermissionError, resolveHostAddresses } from "#veryfront/platform/compat/dns.ts";
import { getDenoRuntime, isBun, isNode } from "#veryfront/platform/compat/runtime.ts";
import {
  beginRequestAttempt,
  type RequestAttempt,
} from "#veryfront/platform/compat/http/request-timing.ts";
import type {
  ResolveWorkerHost,
  WorkerEgressFetch,
  WorkerEgressPinnedFetch,
  WorkerEgressRedirect,
} from "./worker-egress-types.ts";
import type { NameToolCall } from "./worker-types.ts";
import type { ProvisionalRenderGate } from "./provisional-render.ts";
import { currentRenderMark } from "./worker-render-mark.ts";
import { fetchWithPinnedAddresses } from "#veryfront/platform/compat/http/pinned-fetch.ts";
import {
  assertNativeRequestProcessing,
  copyNativeHeaders,
  createNativeRequestInit,
  nativeFetchArguments,
  readOwnInitField,
} from "#veryfront/platform/compat/http/native-request-init.ts";

const IntrinsicReflectApply = Reflect.apply;
const ObjectDefineProperty = Object.defineProperty;
const ObjectCreate = Object.create;

function sealHostResponse(response: Response): Response {
  defineOwnDataProperty(response, "ok", IntrinsicReflectApply(ResponseOk, response, []), {
    configurable: true,
  });
  defineOwnDataProperty(
    response,
    "statusText",
    IntrinsicReflectApply(ResponseStatusText, response, []),
    { configurable: true },
  );
  defineOwnDataProperty(response, "json", () => IntrinsicReflectApply(ResponseJson, response, []), {
    configurable: true,
  });
  defineOwnDataProperty(response, "text", () => IntrinsicReflectApply(ResponseText, response, []), {
    configurable: true,
  });
  defineOwnDataProperty(
    response,
    "arrayBuffer",
    () => IntrinsicReflectApply(ResponseArrayBuffer, response, []),
    { configurable: true },
  );
  defineOwnDataProperty(
    response,
    "clone",
    () => sealHostResponse(IntrinsicReflectApply(ResponseClone, response, []) as Response),
    { configurable: true },
  );
  const status = IntrinsicReflectApply(ResponseStatus, response, []);
  const headers = IntrinsicReflectApply(ResponseHeaders, response, []) as Headers;
  const body = IntrinsicReflectApply(ResponseBody, response, []) as ReadableStream | null;
  defineOwnDataProperty(response, "status", status, { configurable: true });
  defineOwnDataProperty(response, "headers", headers, { configurable: true });
  defineOwnDataProperty(response, "body", body, { configurable: true });
  defineOwnDataProperty(
    headers,
    "get",
    (name: string) => IntrinsicReflectApply(HeadersGet, headers, [name]),
    { configurable: true },
  );
  if (body) {
    defineOwnDataProperty(
      body,
      "cancel",
      (reason?: unknown) => IntrinsicReflectApply(StreamCancel, body, [reason]),
      { configurable: true },
    );
  }
  return defineOwnDataProperty(response, "then", undefined, { configurable: true });
}

function bindResponseMetadata(response: Response, url: string, redirected: boolean): void {
  const define = (key: string, value: string | boolean): void => {
    const descriptor = IntrinsicReflectApply(ObjectCreate, Object, [null]) as PropertyDescriptor;
    descriptor.configurable = true;
    descriptor.enumerable = true;
    descriptor.value = value;
    IntrinsicReflectApply(ObjectDefineProperty, Object, [response, key, descriptor]);
  };
  define("url", url);
  define("redirected", redirected);
}
const NativeHeaders = Headers;
const NativeRequest = Request;
const NativeResponse = Response;
const ResponseOk = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "ok")!.get!;
const ResponseStatusText = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "statusText")!
  .get!;
const ResponseJson = NativeResponse.prototype.json;
const ResponseText = NativeResponse.prototype.text;
const ResponseArrayBuffer = NativeResponse.prototype.arrayBuffer;
const ResponseClone = NativeResponse.prototype.clone;
const ResponseStatus = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "status")!.get!;
const ResponseHeaders = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "headers")!.get!;
const ResponseBody = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "body")!.get!;
const StreamCancel = ReadableStream.prototype.cancel;
const NativeURL = URL;
const HeadersDelete = NativeHeaders.prototype.delete;
const HeadersGet = NativeHeaders.prototype.get;
const HeadersSet = NativeHeaders.prototype.set;
const StringEndsWith = String.prototype.endsWith;
const StringSlice = String.prototype.slice;
const StringStartsWith = String.prototype.startsWith;
const StringToLowerCase = String.prototype.toLowerCase;
const StringTrim = String.prototype.trim;
const RequestArrayBuffer = NativeRequest.prototype.arrayBuffer;
const RequestGetters = Object.freeze({
  body: resolveInheritedGetter(NativeRequest.prototype, "body"),
  cache: resolveInheritedGetter(NativeRequest.prototype, "cache"),
  credentials: resolveInheritedGetter(NativeRequest.prototype, "credentials"),
  headers: resolveInheritedGetter(NativeRequest.prototype, "headers"),
  keepalive: resolveInheritedGetter(NativeRequest.prototype, "keepalive"),
  method: resolveInheritedGetter(NativeRequest.prototype, "method"),
  mode: resolveInheritedGetter(NativeRequest.prototype, "mode"),
  redirect: resolveInheritedGetter(NativeRequest.prototype, "redirect"),
  referrer: resolveInheritedGetter(NativeRequest.prototype, "referrer"),
  referrerPolicy: resolveInheritedGetter(NativeRequest.prototype, "referrerPolicy"),
  signal: resolveInheritedGetter(NativeRequest.prototype, "signal"),
  url: resolveInheritedGetter(NativeRequest.prototype, "url"),
});
const UrlHrefGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "href")?.get;
const UrlOriginGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "origin")?.get;

function getNativeRequestProperty<TKey extends keyof typeof RequestGetters>(
  request: Request,
  key: TKey,
): Request[TKey] {
  const getter = RequestGetters[key];
  if (!getter) throw new TypeError("Request accessor is unavailable");
  return IntrinsicReflectApply(getter, request, []) as Request[TKey];
}

function getOptionalNativeRequestProperty<TKey extends keyof typeof RequestGetters>(
  request: Request,
  key: TKey,
): Request[TKey] | undefined {
  const getter = RequestGetters[key];
  if (!getter) {
    if (key in NativeRequest.prototype) throw new TypeError("Request accessor is unavailable");
    return undefined;
  }
  return IntrinsicReflectApply(getter, request, []) as Request[TKey];
}

function isNativeRequest(value: unknown): value is Request {
  try {
    if (!RequestGetters.url) return false;
    IntrinsicReflectApply(RequestGetters.url, value, []);
    return true;
  } catch {
    return false;
  }
}

function isNativeUrl(value: unknown): value is URL {
  try {
    if (!UrlHrefGet) return false;
    IntrinsicReflectApply(UrlHrefGet, value, []);
    return true;
  } catch {
    return false;
  }
}

function getNativeUrlHref(value: URL): string {
  if (!UrlHrefGet) throw new TypeError("URL href accessor is unavailable");
  return IntrinsicReflectApply(UrlHrefGet, value, []) as string;
}

function getNativeUrlOrigin(value: URL): string {
  if (!UrlOriginGet) throw new TypeError("URL origin accessor is unavailable");
  return IntrinsicReflectApply(UrlOriginGet, value, []) as string;
}

export const WORKER_INTERNAL_EGRESS_OVERRIDE_ENV = "VERYFRONT_WORKER_ALLOW_INTERNAL_EGRESS";
export const WORKER_INTERNAL_EGRESS_ALLOWED_HOSTS_ENV = "VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS";

export class WorkerEgressBlockedError extends Error {
  override name = "WorkerEgressBlockedError";
}

/** The broker could not complete a request that no rule refused. */
export class WorkerEgressFailedError extends WorkerEgressBlockedError {}

// Blocks raised because the destination is, or resolves to, a private address.
// Recorded at the throw site so callers never infer the reason from a message
// that proxy and broker failures share. Captured intrinsics keep project code
// that replaces WeakSet.prototype methods from forging or erasing an entry.
const NativeWeakSet = WeakSet;
const WeakSetPrototypeAdd = NativeWeakSet.prototype.add;
const WeakSetPrototypeHas = NativeWeakSet.prototype.has;
const privateAddressEgressBlocks = new NativeWeakSet<object>();

function privateAddressEgressBlock(message: string): WorkerEgressBlockedError {
  const error = new WorkerEgressBlockedError(message);
  IntrinsicReflectApply(WeakSetPrototypeAdd, privateAddressEgressBlocks, [error]);
  return error;
}

// The subset of private-address blocks that the hostname allowlist can lift:
// a DNS hostname (not an IP literal or localhost name) whose answer contained a
// private address.
const allowlistablePrivateAddressEgressBlocks = new NativeWeakSet<object>();

function allowlistablePrivateAddressEgressBlock(message: string): WorkerEgressBlockedError {
  const error = privateAddressEgressBlock(message);
  IntrinsicReflectApply(WeakSetPrototypeAdd, allowlistablePrivateAddressEgressBlocks, [error]);
  return error;
}

/**
 * True when the guard blocked a DNS hostname because its answer contained a
 * private address, which listing the hostname in
 * `VERYFRONT_WORKER_ALLOWED_INTERNAL_HOSTS` lifts.
 */
export function isAllowlistablePrivateAddressEgressBlock(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    IntrinsicReflectApply(
      WeakSetPrototypeHas,
      allowlistablePrivateAddressEgressBlocks,
      [error],
    ) as boolean;
}

/**
 * True when the guard blocked a destination because it is, or its DNS answer
 * contains, a private or otherwise non-global address. Proxy connection
 * failures and broker-reported failures reuse the same message but are never
 * recorded here.
 */
export function isPrivateAddressEgressBlock(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    IntrinsicReflectApply(WeakSetPrototypeHas, privateAddressEgressBlocks, [error]) as boolean;
}

export interface WorkerEgressSocksProxyConfig {
  hostname: string;
  port: number;
  username: string;
  password: string;
  /** Socket file the proxy listens on instead of `hostname:port`. */
  path?: string;
}

export interface WorkerEgressHttpBrokerConfig {
  url: string;
  token: string;
  /** Socket file the broker listens on; `url` then names no reachable host. */
  path?: string;
}

/** Where the host's egress broker listens for its worker. */
export type WorkerEgressBrokerTransport = "tcp" | "unix";

/**
 * Host in the broker URL when the broker listens on a socket file. Deno asks
 * for net permission on the URL's host even though the request never leaves
 * the socket; `.invalid` never resolves.
 */
const UNIX_BROKER_HOST = "egress-broker.invalid";

// The relay and the handshake use only what TCP and Unix connections share.
type UnixListen = (options: { transport: "unix"; path: string }) => Deno.TcpListener;
type UnixConnect = (options: { transport: "unix"; path: string }) => Promise<Deno.TcpConn>;

export interface WorkerEgressGuardOptions {
  allowInternalEgress?: boolean;
  allowedInternalHosts?: readonly string[];
  /** Optional exact destination hostnames. An empty set denies every destination. */
  allowedExternalHosts?: readonly string[];
  resolveHost?: ResolveWorkerHost;
  socksProxy?: WorkerEgressSocksProxyConfig;
  httpBroker?: WorkerEgressHttpBrokerConfig;
}

export type InstalledWorkerEgressGuardOptions = WorkerEgressGuardOptions & {
  allowInternalEgress: boolean;
};

export type WorkerEgressTcpConnect = (options: Deno.ConnectOptions) => Promise<Deno.TcpConn>;
export type WorkerEgressTcpListen = (options: Deno.ListenOptions) => Deno.TcpListener;
export type WorkerEgressStartTls = (
  conn: Deno.TcpConn,
  options?: Deno.StartTlsOptions,
) => Promise<Deno.TlsConn>;
export type WorkerEgressCreateHttpClient = (
  options: Deno.CreateHttpClientOptions | (Deno.CreateHttpClientOptions & Deno.TlsCertifiedKeyPem),
) => Deno.HttpClient;
/** Reads a process environment variable; undefined when unset or unreadable. */
export type WorkerEgressReadEnv = (key: string) => string | undefined;

export interface PinnedEgressRuntime {
  connect: WorkerEgressTcpConnect;
  listen: WorkerEgressTcpListen;
  startTls: WorkerEgressStartTls;
  createHttpClient: WorkerEgressCreateHttpClient;
  readEnv: WorkerEgressReadEnv;
  /** The same native connect and listen, typed for socket files. */
  connectUnix: UnixConnect;
  listenUnix: UnixListen;
}

const guardInstalled = Symbol.for("veryfront.workerEgressGuardInstalled");
const guardedFetch = Symbol.for("veryfront.workerEgressGuard.fetch");
const guardedConnect = Symbol.for("veryfront.workerEgressGuard.connect");
const guardedConnectTls = Symbol.for("veryfront.workerEgressGuard.connectTls");

function isObject(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null;
}

export function isInternalEgressOverrideEnabled(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = IntrinsicReflectApply(
    StringToLowerCase,
    IntrinsicReflectApply(StringTrim, value, []),
    [],
  ) as string;
  switch (normalized) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    default:
      return false;
  }
}

function stripIpv6Brackets(value: string): string {
  return IntrinsicReflectApply(StringStartsWith, value, ["["]) &&
      IntrinsicReflectApply(StringEndsWith, value, ["]"])
    ? IntrinsicReflectApply(StringSlice, value, [1, -1])
    : value;
}

function stripIpv6Zone(value: string): string {
  const zoneIndex = value.indexOf("%");
  return zoneIndex === -1 ? value : value.slice(0, zoneIndex);
}

function parseIpv4(value: string): number[] | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;

  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

function parseIpv6(value: string): number[] | null {
  let normalized = privateTextToLowerCase(stripIpv6Zone(stripIpv6Brackets(value)));

  const lastColon = normalized.lastIndexOf(":");
  const dottedSuffix = lastColon === -1 ? "" : normalized.slice(lastColon + 1);
  if (dottedSuffix.includes(".")) {
    const octets = parseIpv4(dottedSuffix);
    if (!octets) return null;
    const high = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const low = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    normalized = `${normalized.slice(0, lastColon)}:${high.toString(16)}:${low.toString(16)}`;
  }

  const compressionIndex = normalized.indexOf("::");
  let parts: string[];
  if (compressionIndex !== -1) {
    if (normalized.indexOf("::", compressionIndex + 2) !== -1) return null;
    const leftText = normalized.slice(0, compressionIndex);
    const rightText = normalized.slice(compressionIndex + 2);
    const left = leftText ? leftText.split(":") : [];
    const right = rightText ? rightText.split(":") : [];
    const omitted = 8 - left.length - right.length;
    if (omitted < 1) return null;
    parts = [...left, ...Array<string>(omitted).fill("0"), ...right];
  } else {
    parts = normalized.split(":");
    if (parts.length !== 8) return null;
  }

  if (parts.length !== 8 || parts.some((part) => !/^[0-9a-f]{1,4}$/.test(part))) {
    return null;
  }
  return parts.map((part) => Number.parseInt(part, 16));
}

function isPrivateIpv4(octets: number[]): boolean {
  const [a = -1, b = -1, c = -1] = octets;
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    // 100.64.0.0/10 — CGNAT shared address space (RFC 6598)
    (a === 100 && b >= 64 && b <= 127) ||
    // 198.18.0.0/15 — benchmarking range (RFC 2544)
    (a === 198 && (b === 18 || b === 19)) ||
    // IETF protocol, documentation, and deprecated relay ranges.
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    // Unspecified, multicast, reserved, and limited broadcast ranges.
    a === 0 ||
    a >= 224
  );
}

function isInternalIpv6(value: string): boolean {
  const hextets = parseIpv6(value);
  if (!hextets) return false;

  const isUnspecified = hextets.every((hextet) => hextet === 0);
  const isLoopback = hextets.slice(0, 7).every((hextet) => hextet === 0) &&
    hextets[7] === 1;
  if (isUnspecified || isLoopback) return true;

  const isIpv4Mapped = hextets.slice(0, 5).every((hextet) => hextet === 0) &&
    hextets[5] === 0xffff;
  if (isIpv4Mapped) {
    const high = hextets[6] ?? 0;
    const low = hextets[7] ?? 0;
    return isPrivateIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  }

  const firstHextet = hextets[0] ?? 0;

  // Block non-global and address-transition ranges. Several transition
  // mechanisms embed an IPv4 destination and can otherwise smuggle a private
  // address through an IPv6-looking literal.
  const isIpv4Compatible = hextets.slice(0, 6).every((hextet) => hextet === 0);
  const isNat64 = firstHextet === 0x0064 &&
    ((hextets[1] === 0xff9b && hextets[2] === 0 && hextets[3] === 0) ||
      hextets[1] === 0xff9b && hextets[2] === 1);
  const isDiscardOnly = firstHextet === 0x0100 &&
    hextets.slice(1, 4).every((hextet) => hextet === 0);
  // The IETF Protocol Assignments aggregate 2001::/23 is not globally reachable.
  const isIetfProtocolAssignment = firstHextet === 0x2001 &&
    ((hextets[1] ?? 0) & 0xfe00) === 0;
  const isDocumentation = firstHextet === 0x2001 && hextets[1] === 0x0db8;
  const isDocumentationV2 = firstHextet === 0x3fff &&
    ((hextets[1] ?? 0) & 0xf000) === 0;
  const isSixToFour = firstHextet === 0x2002;
  const isSiteLocal = (firstHextet & 0xffc0) === 0xfec0;
  const isMulticast = (firstHextet & 0xff00) === 0xff00;
  const isGlobalUnicast = (firstHextet & 0xe000) === 0x2000;

  // fe80::/10 link-local, fc00::/7 unique local.
  return isIpv4Compatible || isNat64 || isDiscardOnly || isIetfProtocolAssignment ||
    isDocumentation || isDocumentationV2 || isSixToFour || isSiteLocal || isMulticast ||
    (firstHextet & 0xffc0) === 0xfe80 || (firstHextet & 0xfe00) === 0xfc00 ||
    !isGlobalUnicast;
}

export function isInternalEgressIp(address: string): boolean {
  const host = stripIpv6Zone(stripIpv6Brackets(privateTextToLowerCase(privateTextTrim(address))));
  const ipv4 = parseIpv4(host);
  if (ipv4) return isPrivateIpv4(ipv4);
  return host.includes(":") && isInternalIpv6(host);
}

function isIpLiteral(address: string): boolean {
  const host = stripIpv6Zone(stripIpv6Brackets(privateTextToLowerCase(privateTextTrim(address))));
  return parseIpv4(host) !== null || parseIpv6(host) !== null;
}

function isLocalhostName(hostname: string): boolean {
  const normalized = privateTextToLowerCase(privateTextTrim(hostname));
  return normalized === "localhost" || normalized.endsWith(".localhost");
}

function normalizeInternalHost(hostname: string): string {
  return stripIpv6Brackets(privateTextToLowerCase(privateTextTrim(hostname)));
}

function parseAllowedInternalHosts(value: string | undefined): string[] {
  if (!value) return [];

  const parsed = value.split(",").map((host) => normalizeInternalHost(host)).filter((host) =>
    host.length > 0
  );
  return [...new Set(parsed)];
}

function getAllowedInternalHosts(): string[] {
  return parseAllowedInternalHosts(getHostEnv(WORKER_INTERNAL_EGRESS_ALLOWED_HOSTS_ENV));
}

function isAllowedInternalHost(hostname: string, options: WorkerEgressGuardOptions): boolean {
  const entries = options.allowedInternalHosts ?? getAllowedInternalHosts();
  // Only DNS hostnames may be allowlisted: IP literals and localhost names in
  // the allowlist would bypass the metadata/loopback guard without the
  // explicit allowInternalEgress override.
  const allowlist = entries.map((host) => normalizeInternalHost(host)).filter((host) =>
    host.length > 0 && !isIpLiteral(host) && !isLocalhostName(host)
  );
  if (allowlist.length === 0) return false;
  const host = normalizeInternalHost(hostname);
  if (isIpLiteral(host) || isLocalhostName(host)) return false;
  return allowlist.includes(host);
}

async function defaultResolveHost(hostname: string): Promise<string[]> {
  return await resolveHostAddresses(hostname);
}

function getUrlHostname(input: string | URL | Request): string | null {
  const url = isNativeUrl(input)
    ? input
    : isNativeRequest(input)
    ? new NativeURL(getNativeRequestProperty(input, "url"))
    : new NativeURL(String(input));

  if (
    url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ws:" &&
    url.protocol !== "wss:"
  ) {
    return null;
  }

  return stripIpv6Brackets(url.hostname);
}

function assertDeclaredHost(hostname: string, options: WorkerEgressGuardOptions): void {
  const host = normalizeInternalHost(hostname);
  if (options.allowedExternalHosts !== undefined) {
    const declared = options.allowedExternalHosts;
    let admitted = false;
    for (let index = 0; index < declared.length; index++) {
      if (host === normalizeInternalHost(declared[index]!)) admitted = true;
    }
    if (!admitted) {
      throw new WorkerEgressBlockedError(
        `Worker network egress blocked for undeclared host: ${hostname}`,
      );
    }
  }
}

export async function assertWorkerEgressAllowed(
  target: string | URL | Request,
  options: WorkerEgressGuardOptions = {},
): Promise<void> {
  const hostname = getUrlHostname(target);
  if (!hostname) return;

  await resolveWorkerHostEgressAddresses(hostname, options);
}

export async function assertWorkerHostEgressAllowed(
  hostname: string,
  options: WorkerEgressGuardOptions = {},
): Promise<void> {
  await resolveWorkerHostEgressAddresses(hostname, options);
}

// Kubernetes enforces the route restriction. Fail before dispatch when the
// resolved address already tells us the request would time out.
function assertPublicRouteAvailable(address: string): void {
  if (
    getHostBootEnv("VERYFRONT_PUBLIC_INTERNET_EGRESS") === "false" &&
    !isInternalEgressIp(address)
  ) {
    throw new WorkerEgressBlockedError(
      "Public internet access is disabled. Use the AI gateway for models. For tools, use a connection or a registered MCP server.",
    );
  }
}

async function resolveWorkerHostEgressAddresses(
  hostname: string,
  options: WorkerEgressGuardOptions,
  signal?: AbortSignal,
  allowedResolvedAddresses: readonly string[] = [],
): Promise<string[]> {
  const allowInternalEgress = options.allowInternalEgress === true;

  const host = stripIpv6Brackets(privateTextToLowerCase(privateTextTrim(hostname)));
  assertDeclaredHost(host, options);
  const allowedInternalHost = isAllowedInternalHost(host, options);
  if (
    !allowInternalEgress && !allowedInternalHost &&
    (isLocalhostName(host) || isInternalEgressIp(host))
  ) {
    throw privateAddressEgressBlock(
      `Worker network egress blocked for internal host: ${hostname}`,
    );
  }
  if (isIpLiteral(host)) {
    assertPublicRouteAvailable(host);
    return [host];
  }

  const resolveHost = options.resolveHost ?? defaultResolveHost;
  let addresses: string[];
  try {
    addresses = await waitForOperation(resolveHost(host), signal);
  } catch (error) {
    // The broker boundary forwards only WorkerEgressBlockedError messages and
    // collapses everything else into a generic failure, so translate the DNS
    // permission diagnosis here or it never reaches the primary consumer.
    if (error instanceof DnsPermissionError) {
      // Keep the resolver's error (and its NotCapable cause) on the chain so
      // logs that walk causes still see the original permission failure.
      throw new WorkerEgressBlockedError(
        `Worker network egress blocked: ${error.message}`,
        { cause: error },
      );
    }
    throw error;
  }
  if (addresses.length === 0) {
    throw new WorkerEgressBlockedError(
      `Worker network egress blocked: unable to resolve host ${hostname}`,
    );
  }

  const normalizedAddresses: string[] = [];
  for (const address of addresses) {
    const normalizedAddress = stripIpv6Zone(
      stripIpv6Brackets(privateTextToLowerCase(privateTextTrim(address))),
    );
    if (!isIpLiteral(normalizedAddress)) {
      throw new WorkerEgressBlockedError(
        `Worker network egress blocked: resolver returned an invalid address for host ${hostname}`,
      );
    }
    if (
      !allowInternalEgress && !allowedInternalHost &&
      isInternalEgressIp(normalizedAddress) &&
      !allowedResolvedAddresses.includes(normalizedAddress)
    ) {
      throw allowlistablePrivateAddressEgressBlock(
        `Worker network egress blocked for host: ${hostname}`,
      );
    }
    assertPublicRouteAvailable(normalizedAddress);
    if (!normalizedAddresses.includes(normalizedAddress)) {
      normalizedAddresses.push(normalizedAddress);
    }
  }
  return normalizedAddresses;
}

function getConnectHostname(options: unknown): string | null {
  if (!isObject(options)) return null;
  const transport = options.transport;
  if (transport !== undefined && transport !== "tcp") return null;
  const hostname = options.hostname;
  return typeof hostname === "string" ? hostname : "127.0.0.1";
}

function getPinnedEgressRuntime(
  override?: Partial<PinnedEgressRuntime>,
): PinnedEgressRuntime {
  const deno = getDenoRuntime();
  const connect = override?.connect ??
    deno?.connect?.bind(deno) as WorkerEgressTcpConnect | undefined;
  const listen = override?.listen ?? deno?.listen?.bind(deno) as WorkerEgressTcpListen | undefined;
  const startTls = override?.startTls ??
    deno?.startTls?.bind(deno) as WorkerEgressStartTls | undefined;
  const createHttpClient = override?.createHttpClient ??
    deno?.createHttpClient?.bind(deno) as WorkerEgressCreateHttpClient | undefined;

  const connectUnix = override?.connectUnix ??
    deno?.connect?.bind(deno) as UnixConnect | undefined;
  const listenUnix = override?.listenUnix ?? deno?.listen?.bind(deno) as UnixListen | undefined;

  const envGet = deno?.env?.get?.bind(deno.env);
  const readEnv = override?.readEnv ?? ((key: string) => {
    try {
      return envGet?.(key);
    } catch {
      // Without env permission the value cannot be checked here; the pinned
      // tunnel's receipt check still rejects a response that skipped it.
      return undefined;
    }
  });

  if (!connect || !listen || !startTls || !createHttpClient || !connectUnix || !listenUnix) {
    throw new WorkerEgressBlockedError(
      "Worker network egress blocked: a DNS-pinned transport is unavailable",
    );
  }
  return { connect, listen, startTls, createHttpClient, readEnv, connectUnix, listenUnix };
}

const NO_PROXY_ENV_KEYS = ["NO_PROXY", "no_proxy"] as const;

function ipPrefixMatches(
  address: readonly number[],
  network: readonly number[],
  prefixLength: number,
  bitsPerPart: number,
): boolean {
  let remaining = prefixLength;
  for (let index = 0; index < address.length && remaining > 0; index++) {
    const bits = Math.min(bitsPerPart, remaining);
    const shift = bitsPerPart - bits;
    if ((address[index]! >> shift) !== (network[index]! >> shift)) return false;
    remaining -= bits;
  }
  return true;
}

/**
 * Whether one NO_PROXY list would send a request for `hostname` around an
 * HttpClient's own proxy. It follows Deno's rules (exact or dot-suffix domain,
 * IP address, CIDR, `*`) but matches wider on purpose: it ignores case and
 * lets `*` cover IP literals, which Deno does not.
 */
function noProxyListCovers(hostname: string, noProxy: string): boolean {
  const host = parseNoProxyHost(hostname);
  const entries = noProxy.split(",");
  for (let index = 0; index < entries.length; index++) {
    if (noProxyEntryCovers(host, privateTextToLowerCase(privateTextTrim(entries[index]!)))) {
      return true;
    }
  }
  return false;
}

interface NoProxyHost {
  name: string;
  ipv4: number[] | null;
  ipv6: number[] | null;
}

function parseNoProxyHost(hostname: string): NoProxyHost {
  let name = privateTextToLowerCase(stripIpv6Brackets(privateTextTrim(hostname)));
  if (IntrinsicReflectApply(StringEndsWith, name, ["."])) name = privateTextSlice(name, 0, -1);
  const ipv4 = parseIpv4(name);
  return { name, ipv4, ipv6: ipv4 ? null : parseIpv6(name) };
}

/** Whether one normalized (trimmed, lower-case) NO_PROXY entry covers the host. */
function noProxyEntryCovers(host: NoProxyHost, entry: string): boolean {
  if (entry === "") return false;
  if (entry === "*") return true;

  const slash = entry.indexOf("/");
  const addressText = stripIpv6Brackets(slash === -1 ? entry : entry.slice(0, slash));
  const entryIpv4 = parseIpv4(addressText);
  if (entryIpv4) {
    return host.ipv4 !== null && ipEntryCovers(host.ipv4, entryIpv4, entry, slash, 32, 8);
  }
  const entryIpv6 = parseIpv6(addressText);
  if (entryIpv6) {
    return host.ipv6 !== null && ipEntryCovers(host.ipv6, entryIpv6, entry, slash, 128, 16);
  }

  const domain = IntrinsicReflectApply(StringStartsWith, entry, ["."])
    ? privateTextSlice(entry, 1)
    : entry;
  if (domain === "") return false;
  return host.name === domain ||
    IntrinsicReflectApply(StringEndsWith, host.name, [`.${domain}`]);
}

/** Whether an IP or CIDR entry covers the host address; a malformed prefix covers nothing. */
function ipEntryCovers(
  address: readonly number[],
  network: readonly number[],
  entry: string,
  slash: number,
  maxPrefix: number,
  bitsPerPart: number,
): boolean {
  const prefixText = slash === -1 ? String(maxPrefix) : entry.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) return false;
  const prefixLength = Number(prefixText);
  if (prefixLength > maxPrefix) return false;
  return ipPrefixMatches(address, network, prefixLength, bitsPerPart);
}

/**
 * Deno applies NO_PROXY to every HttpClient, even one created with its own
 * proxy. A matching entry would send the request straight to the target, past
 * the egress proxy's resolver, internal-address block and address pinning.
 * Refuse before anything is sent. The env is read at send time because it is
 * process-wide and can change after the guard starts.
 */
function assertProxyRoutingNotBypassed(hostname: string, runtime: PinnedEgressRuntime): void {
  for (let index = 0; index < NO_PROXY_ENV_KEYS.length; index++) {
    const value = runtime.readEnv(NO_PROXY_ENV_KEYS[index]!);
    if (value && noProxyListCovers(hostname, value)) {
      throw new WorkerEgressBlockedError(
        `Worker network egress blocked: ${
          NO_PROXY_ENV_KEYS[index]
        } would route this request around the egress proxy`,
      );
    }
  }
}

function safeClose(connection: { close(): void }): void {
  try {
    connection.close();
  } catch {
    // The connection may already be closed by its peer.
  }
}

const MAX_WORKER_EGRESS_SOCKS_CONNECTIONS = 32;
const MAX_WORKER_EGRESS_BROKER_REQUESTS = 32;
const SOCKS_HANDSHAKE_TIMEOUT_MS = 10_000;
const SOCKS_RELAY_BUFFER_BYTES = 16 * 1024;
const PROVISIONAL_REQUEST_REFUSED =
  "Worker network egress blocked: until its render is accepted, a page can only send GET and HEAD requests";

function trackHandler(
  handlers: Set<Promise<void>>,
  operation: Promise<void>,
): void {
  const tracked = operation.finally(() => handlers.delete(tracked));
  handlers.add(tracked);
}

async function drainHandlers(handlers: Set<Promise<void>>): Promise<void> {
  while (handlers.size > 0) {
    await Promise.all(handlers);
  }
}

async function readExactly(connection: Deno.Conn, length: number): Promise<Uint8Array> {
  const result = new Uint8Array(length);
  let offset = 0;
  while (offset < length) {
    const read = await connection.read(result.subarray(offset));
    if (read === null) throw new Error("SOCKS proxy connection closed during handshake");
    offset += read;
  }
  return result;
}

async function writeAll(connection: Deno.Conn, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const written = await connection.write(bytes.subarray(offset));
    if (written === 0) throw new Error("SOCKS proxy connection stopped accepting data");
    offset += written;
  }
}

function waitForOperation<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;

  const completion = createPrivateDeferred<T>();
  const { resolve, reject } = completion;
  const onAbort = () =>
    reject(getAbortSignalReason(signal) ?? new DOMException("Aborted", "AbortError"));
  if (isAbortSignalAborted(signal)) {
    onAbort();
  } else {
    addAbortSignalListenerOnce(signal, onAbort);
  }

  void chainPrivatePromise(operation, (value) => {
    removeAbortSignalListener(signal, onAbort);
    resolve(value);
  }, (error) => {
    removeAbortSignalListener(signal, onAbort);
    reject(error);
  });
  return completion.promise;
}

async function relayTcpConnections(
  left: Deno.Conn,
  right: Deno.Conn,
  shutdownSignal: AbortSignal,
  admitsLeft: () => boolean = () => true,
): Promise<void> {
  const failureController = new AbortController();
  const signal = AbortSignal.any([shutdownSignal, failureController.signal]);
  const abortConnections = () => {
    safeClose(left);
    safeClose(right);
  };
  if (signal.aborted) abortConnections();
  else signal.addEventListener("abort", abortConnections, { once: true });

  const relay = async (source: Deno.Conn, destination: Deno.Conn): Promise<void> => {
    try {
      const buffer = new Uint8Array(SOCKS_RELAY_BUFFER_BYTES);
      while (true) {
        const read = await source.read(buffer);
        if (read === null) {
          await destination.closeWrite();
          return;
        }
        if (source === left && !admitsLeft()) {
          throw new WorkerEgressBlockedError(PROVISIONAL_REQUEST_REFUSED);
        }
        await writeAll(destination, buffer.subarray(0, read));
      }
    } catch (error) {
      if (!signal.aborted) failureController.abort(error);
      throw error;
    }
  };

  const results = await Promise.allSettled([
    relay(left, right),
    relay(right, left),
  ]);
  signal.removeEventListener("abort", abortConnections);
  const failure = results.find((result): result is PromiseRejectedResult =>
    result.status === "rejected"
  );
  if (failure && !shutdownSignal.aborted) throw failure.reason;
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

function hostsMatch(left: string, right: string): boolean {
  const leftV4 = parseIpv4(stripIpv6Brackets(left));
  const rightV4 = parseIpv4(stripIpv6Brackets(right));
  if (leftV4 || rightV4) {
    return leftV4 !== null && rightV4 !== null &&
      leftV4.every((value, index) => value === rightV4[index]);
  }

  const leftV6 = parseIpv6(left);
  const rightV6 = parseIpv6(right);
  if (leftV6 || rightV6) {
    return leftV6 !== null && rightV6 !== null &&
      leftV6.every((value, index) => value === rightV6[index]);
  }

  const normalizeName = (value: string) => {
    const normalized = privateTextToLowerCase(privateTextTrim(value));
    return privateTextEndsWith(normalized, ".") ? privateTextSlice(normalized, 0, -1) : normalized;
  };
  return normalizeName(left) === normalizeName(right);
}

async function readSocksTarget(connection: Deno.Conn): Promise<{ hostname: string; port: number }> {
  const request = await readExactly(connection, 4);
  if (request[0] !== 0x05 || request[1] !== 0x01 || request[2] !== 0x00) {
    throw new Error("SOCKS proxy received an unsupported request");
  }

  let hostname: string;
  switch (request[3]) {
    case 0x01: {
      hostname = [...await readExactly(connection, 4)].join(".");
      break;
    }
    case 0x03: {
      const [length = 0] = await readExactly(connection, 1);
      if (length === 0) throw new Error("SOCKS proxy received an empty hostname");
      hostname = new TextDecoder("utf-8", { fatal: true }).decode(
        await readExactly(connection, length),
      );
      break;
    }
    case 0x04: {
      const address = await readExactly(connection, 16);
      const hextets: string[] = [];
      for (let index = 0; index < address.length; index += 2) {
        hextets.push((((address[index] ?? 0) << 8) | (address[index + 1] ?? 0)).toString(16));
      }
      hostname = hextets.join(":");
      break;
    }
    default:
      throw new Error("SOCKS proxy received an unsupported address type");
  }

  const portBytes = await readExactly(connection, 2);
  return { hostname, port: ((portBytes[0] ?? 0) << 8) | (portBytes[1] ?? 0) };
}

async function authenticateSocksClient(
  connection: Deno.Conn,
  username: Uint8Array,
  password: Uint8Array,
): Promise<boolean> {
  const greeting = await readExactly(connection, 2);
  if (greeting[0] !== 0x05) return false;
  const methods = await readExactly(connection, greeting[1] ?? 0);
  if (!methods.includes(0x02)) {
    await writeAll(connection, new Uint8Array([0x05, 0xff]));
    return false;
  }
  await writeAll(connection, new Uint8Array([0x05, 0x02]));

  const authHeader = await readExactly(connection, 2);
  if (authHeader[0] !== 0x01) return false;
  const receivedUsername = await readExactly(connection, authHeader[1] ?? 0);
  const [passwordLength = 0] = await readExactly(connection, 1);
  const receivedPassword = await readExactly(connection, passwordLength);
  const authenticated = constantTimeEqual(receivedUsername, username) &&
    constantTimeEqual(receivedPassword, password);
  await writeAll(connection, new Uint8Array([0x01, authenticated ? 0x00 : 0x01]));
  return authenticated;
}

function encodeSocksTarget(hostname: string, port: number): Uint8Array {
  const normalizedHostname = stripIpv6Brackets(hostname);
  const ipv4 = parseIpv4(normalizedHostname);
  let address: Uint8Array;
  let addressType: number;
  if (ipv4) {
    addressType = 0x01;
    address = new Uint8Array(ipv4);
  } else {
    const ipv6 = parseIpv6(normalizedHostname);
    if (ipv6) {
      addressType = 0x04;
      address = new Uint8Array(16);
      for (let index = 0; index < ipv6.length; index++) {
        const hextet = ipv6[index] ?? 0;
        address[index * 2] = hextet >> 8;
        address[index * 2 + 1] = hextet & 0xff;
      }
    } else {
      addressType = 0x03;
      const encodedHostname = new TextEncoder().encode(normalizedHostname);
      if (encodedHostname.length === 0 || encodedHostname.length > 255) {
        throw new WorkerEgressBlockedError(
          "Worker network egress blocked: hostname is too long for the proxy transport",
        );
      }
      address = new Uint8Array(encodedHostname.length + 1);
      address[0] = encodedHostname.length;
      address.set(encodedHostname, 1);
    }
  }

  const request = new Uint8Array(3 + 1 + address.length + 2);
  request.set([0x05, 0x01, 0x00, addressType], 0);
  request.set(address, 4);
  request[request.length - 2] = port >> 8;
  request[request.length - 1] = port & 0xff;
  return request;
}

async function discardSocksAddress(connection: Deno.Conn, addressType: number): Promise<void> {
  switch (addressType) {
    case 0x01:
      await readExactly(connection, 4);
      return;
    case 0x03: {
      const [length = 0] = await readExactly(connection, 1);
      await readExactly(connection, length);
      return;
    }
    case 0x04:
      await readExactly(connection, 16);
      return;
    default:
      throw new Error("SOCKS proxy returned an unsupported address type");
  }
}

/**
 * Open the proxy's socket file. Callers were written for TCP, so the two TCP
 * tuning methods exist and do nothing.
 */
async function connectUnixProxy(
  path: string,
  connect: UnixConnect,
  signal?: AbortSignal,
): Promise<Deno.TcpConn> {
  // A Unix connect takes no signal, so cancellation is checked on both sides of it.
  signal?.throwIfAborted();
  const connection = await connect({ transport: "unix", path });
  if (signal?.aborted) {
    safeClose(connection);
    throw signal.reason;
  }
  const noop = () => {};
  ObjectDefineProperty(connection, "setNoDelay", { value: noop, configurable: true });
  ObjectDefineProperty(connection, "setKeepAlive", { value: noop, configurable: true });
  return connection;
}

async function connectThroughWorkerEgressProxy(
  hostname: string,
  port: number,
  proxy: WorkerEgressSocksProxyConfig,
  runtime: PinnedEgressRuntime,
  signal?: AbortSignal,
): Promise<Deno.TcpConn> {
  const connection = proxy.path === undefined
    ? await runtime.connect({
      hostname: proxy.hostname,
      port: proxy.port,
      transport: "tcp",
      signal,
    })
    : await connectUnixProxy(proxy.path, runtime.connectUnix, signal);
  const abortConnection = () => safeClose(connection);
  signal?.addEventListener("abort", abortConnection, { once: true });
  try {
    await writeAll(connection, new Uint8Array([0x05, 0x01, 0x02]));
    const method = await readExactly(connection, 2);
    if (method[0] !== 0x05 || method[1] !== 0x02) {
      throw new Error("Worker egress proxy rejected authentication");
    }

    const username = new TextEncoder().encode(proxy.username);
    const password = new TextEncoder().encode(proxy.password);
    if (username.length > 255 || password.length > 255) {
      throw new Error("Worker egress proxy credentials are invalid");
    }
    const auth = new Uint8Array(3 + username.length + password.length);
    auth.set([0x01, username.length], 0);
    auth.set(username, 2);
    auth[username.length + 2] = password.length;
    auth.set(password, username.length + 3);
    await writeAll(connection, auth);
    const authResponse = await readExactly(connection, 2);
    if (authResponse[0] !== 0x01 || authResponse[1] !== 0x00) {
      throw new Error("Worker egress proxy authentication failed");
    }

    await writeAll(connection, encodeSocksTarget(hostname, port));
    const response = await readExactly(connection, 4);
    if (response[0] !== 0x05 || response[1] !== 0x00 || response[2] !== 0x00) {
      throw new WorkerEgressBlockedError(
        `Worker network egress blocked for host: ${hostname}`,
      );
    }
    await discardSocksAddress(connection, response[3] ?? 0);
    await readExactly(connection, 2);
    signal?.removeEventListener("abort", abortConnection);
    return connection;
  } catch (error) {
    signal?.removeEventListener("abort", abortConnection);
    safeClose(connection);
    throw error;
  }
}

async function connectFirstAddress(
  addresses: readonly string[],
  port: number,
  connect: WorkerEgressTcpConnect,
  signal: AbortSignal,
): Promise<Deno.TcpConn> {
  let lastError: unknown;
  for (const hostname of addresses) {
    try {
      const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      return await connect({ hostname, port, transport: "tcp", signal: attemptSignal });
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      lastError = error;
    }
  }
  throw lastError ?? new Error("No validated address was available");
}

interface PinnedSocksTunnel {
  client: Deno.HttpClient;
  /** Whether the client's request reached the tunnel and claimed it. */
  wasClaimed(): boolean;
  abort(): void;
  closeListener(): void;
  closed: Promise<void>;
}

function randomCredential(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function startPinnedSocksTunnel(
  expectedHostname: string,
  addresses: readonly string[],
  port: number,
  runtime: PinnedEgressRuntime,
  timing?: RequestAttempt,
): PinnedSocksTunnel {
  const listener = runtime.listen({ hostname: "127.0.0.1", port: 0 });
  const listenerAddress = listener.addr;
  if (listenerAddress.transport !== "tcp") {
    safeClose(listener);
    throw new WorkerEgressBlockedError(
      "Worker network egress blocked: unable to create a pinned transport",
    );
  }

  const usernameText = `vf-${randomCredential()}`;
  const passwordText = randomCredential();
  const encoder = new TextEncoder();
  const username = encoder.encode(usernameText);
  const password = encoder.encode(passwordText);
  const controller = new AbortController();
  const connections = new Set<Deno.Conn>();
  const handlers = new Set<Promise<void>>();
  let accepting = true;
  let claimed = false;

  const closeListener = () => {
    if (!accepting) return;
    accepting = false;
    safeClose(listener);
  };

  const abort = () => {
    closeListener();
    controller.abort(new Error("Pinned egress tunnel closed"));
    for (const connection of connections) safeClose(connection);
  };

  const handleConnection = async (downstream: Deno.TcpConn): Promise<void> => {
    connections.add(downstream);
    const handshakeController = new AbortController();
    let handshakeExpired = false;
    const handshakeTimeout = setTimeout(() => {
      handshakeExpired = true;
      handshakeController.abort(new Error("SOCKS proxy handshake timed out"));
      safeClose(downstream);
    }, SOCKS_HANDSHAKE_TIMEOUT_MS);
    let upstream: Deno.TcpConn | undefined;
    let responseStarted = false;
    let ownsClaim = false;
    try {
      const authenticated = await authenticateSocksClient(downstream, username, password);
      if (!authenticated || claimed) return;

      const target = await readSocksTarget(downstream);
      if (target.port !== port || !hostsMatch(target.hostname, expectedHostname)) {
        await writeAll(
          downstream,
          new Uint8Array([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
        );
        return;
      }

      claimed = true;
      ownsClaim = true;
      closeListener();
      for (const connection of connections) {
        if (connection !== downstream) safeClose(connection);
      }
      clearTimeout(handshakeTimeout);
      if (handshakeExpired) return;
      timing?.connecting();
      upstream = await connectFirstAddress(
        addresses,
        port,
        runtime.connect,
        AbortSignal.any([controller.signal, handshakeController.signal]),
      );
      timing?.connected();
      connections.add(upstream);
      responseStarted = true;
      await writeAll(
        downstream,
        new Uint8Array([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
      );

      await relayTcpConnections(downstream, upstream, controller.signal);
    } catch {
      if (!responseStarted) {
        await writeAll(
          downstream,
          new Uint8Array([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
        ).catch(() => undefined);
      }
    } finally {
      clearTimeout(handshakeTimeout);
      safeClose(downstream);
      connections.delete(downstream);
      if (upstream) {
        safeClose(upstream);
        connections.delete(upstream);
      }
      if (ownsClaim) abort();
    }
  };

  const acceptLoop = async () => {
    while (accepting && !claimed) {
      try {
        const connection = await listener.accept();
        if (handlers.size >= MAX_WORKER_EGRESS_SOCKS_CONNECTIONS) {
          safeClose(connection);
          continue;
        }
        trackHandler(handlers, handleConnection(connection));
      } catch {
        if (accepting) abort();
        return;
      }
    }
  };
  const acceptTask = acceptLoop();
  const closed = (async () => {
    await acceptTask;
    await drainHandlers(handlers);
    connections.clear();
  })();

  let client: Deno.HttpClient;
  try {
    client = runtime.createHttpClient({
      proxy: {
        transport: "socks5",
        url: `socks5h://127.0.0.1:${listenerAddress.port}`,
        basicAuth: { username: usernameText, password: passwordText },
      },
    });
  } catch (error) {
    abort();
    throw error;
  }

  return { client, wasClaimed: () => claimed, abort, closeListener, closed };
}

export interface WorkerEgressSocksProxy {
  config: WorkerEgressSocksProxyConfig;
  close(): void;
  /** Resolves after the listener and every admitted connection have stopped. */
  closed: Promise<void>;
}

export function startWorkerEgressSocksProxy(
  options: WorkerEgressGuardOptions = {},
  runtimeOverride?: Partial<PinnedEgressRuntime>,
  socketPath?: string,
  renderGate?: ProvisionalRenderGate,
): WorkerEgressSocksProxy {
  const runtime = getPinnedEgressRuntime(runtimeOverride);
  let listener: Deno.TcpListener;
  let port = 0;
  if (socketPath === undefined) {
    listener = runtime.listen({ hostname: "127.0.0.1", port: 0 });
    const address = listener.addr;
    if (address.transport !== "tcp") {
      safeClose(listener);
      throw new Error("Worker egress proxy requires a TCP listener");
    }
    port = address.port;
  } else {
    listener = runtime.listenUnix({ transport: "unix", path: socketPath });
  }

  const config: WorkerEgressSocksProxyConfig = {
    hostname: "127.0.0.1",
    port,
    username: `vf-${randomCredential()}`,
    password: randomCredential(),
    ...(socketPath === undefined ? {} : { path: socketPath }),
  };
  const encoder = new TextEncoder();
  const username = encoder.encode(config.username);
  const password = encoder.encode(config.password);
  const controller = new AbortController();
  const connections = new Set<Deno.Conn>();
  const handlers = new Set<Promise<void>>();
  let open = true;

  const close = () => {
    if (!open) return;
    open = false;
    controller.abort(new Error("Worker egress proxy closed"));
    safeClose(listener);
    for (const connection of connections) safeClose(connection);
  };

  const handleConnection = async (downstream: Deno.TcpConn): Promise<void> => {
    connections.add(downstream);
    const handshakeController = new AbortController();
    let handshakeExpired = false;
    const handshakeTimeout = setTimeout(() => {
      handshakeExpired = true;
      handshakeController.abort(new Error("SOCKS proxy handshake timed out"));
      safeClose(downstream);
    }, SOCKS_HANDSHAKE_TIMEOUT_MS);
    let upstream: Deno.TcpConn | undefined;
    let responseStarted = false;
    try {
      if (!await authenticateSocksClient(downstream, username, password)) return;
      const admits = () => renderGate?.admitsUnmarked() ?? true;
      if (!admits()) throw new WorkerEgressBlockedError(PROVISIONAL_REQUEST_REFUSED);
      const target = await readSocksTarget(downstream);
      const handshakeSignal = AbortSignal.any([
        controller.signal,
        handshakeController.signal,
      ]);
      const addresses = await resolveWorkerHostEgressAddresses(
        target.hostname,
        options,
        handshakeSignal,
      );
      if (handshakeExpired) return;
      upstream = await connectFirstAddress(
        addresses,
        target.port,
        runtime.connect,
        handshakeSignal,
      );
      connections.add(upstream);
      clearTimeout(handshakeTimeout);
      responseStarted = true;
      await writeAll(
        downstream,
        new Uint8Array([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
      );

      await relayTcpConnections(downstream, upstream, controller.signal, admits);
    } catch {
      if (!responseStarted) {
        await writeAll(
          downstream,
          new Uint8Array([0x05, 0x02, 0x00, 0x01, 0, 0, 0, 0, 0, 0]),
        ).catch(() => undefined);
      }
    } finally {
      clearTimeout(handshakeTimeout);
      safeClose(downstream);
      connections.delete(downstream);
      if (upstream) {
        safeClose(upstream);
        connections.delete(upstream);
      }
    }
  };

  const acceptLoop = async () => {
    while (open) {
      try {
        const connection = await listener.accept();
        if (handlers.size >= MAX_WORKER_EGRESS_SOCKS_CONNECTIONS) {
          // A connection dropped here must not go unnoticed by an undecided render.
          renderGate?.admitsUnmarked();
          safeClose(connection);
          continue;
        }
        trackHandler(handlers, handleConnection(connection));
      } catch {
        if (open) close();
      }
    }
  };
  const acceptTask = acceptLoop();
  const closed = (async () => {
    await acceptTask;
    await drainHandlers(handlers);
    connections.clear();
  })();

  return { config, close, closed };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_EGRESS_REDIRECTS = 20;
const BROKER_AUTH_HEADER = "x-veryfront-egress-auth";
const BROKER_TARGET_HEADER = "x-veryfront-egress-target";
const BROKER_ERROR_HEADER = "x-veryfront-egress-error";
const BROKER_RENDER_HEADER = "x-veryfront-egress-render";
const BROKER_CONTENT_ENCODING_HEADER = "x-veryfront-egress-content-encoding";
const BROKER_CONTENT_LENGTH_HEADER = "x-veryfront-egress-content-length";
/** Only the host names tool calls. What a worker sends in these headers is dropped. */
const ENCLOSING_TOOL_CALL_HEADER = "x-veryfront-enclosing-tool-call";
const REGISTERED_TOOL_CALL_HEADER = "x-veryfront-registered-tool-call";

const HOP_BY_HOP_HEADERS = [
  "connection",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
] as const;

// Fetch only strips a small set of credentials automatically. Provider SDKs
// also use API-key headers, so the guard must remove those before a
// cross-origin redirect can be followed.
const CROSS_ORIGIN_CREDENTIAL_HEADERS = [
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-goog-api-key",
] as const;

/** Headers that describe a request body, dropped when a redirect drops the body. */
const BODY_HEADERS = [
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-type",
] as const;

function stripHopByHopHeaders(headers: Headers): void {
  // Indexed: a for-of would run a patchable array iterator while the headers
  // hold credentials.
  for (let index = 0; index < HOP_BY_HOP_HEADERS.length; index++) {
    IntrinsicReflectApply(HeadersDelete, headers, [HOP_BY_HOP_HEADERS[index]]);
  }
}

function createSocksHttpClient(
  config: WorkerEgressSocksProxyConfig,
  createHttpClient: WorkerEgressCreateHttpClient,
): Deno.HttpClient {
  return createHttpClient({
    proxy: {
      transport: "socks5",
      url: `socks5h://${config.hostname}:${config.port}`,
      basicAuth: { username: config.username, password: config.password },
    },
  });
}

let unixBrokerClientCache: { path: string; client: Deno.HttpClient } | undefined;

/** One HTTP client per broker socket file; a worker has one broker. */
function unixBrokerClient(
  path: string,
  createHttpClient: WorkerEgressCreateHttpClient,
): Deno.HttpClient {
  if (unixBrokerClientCache?.path !== path) {
    const options = { proxy: { transport: "unix", path } } as Deno.CreateHttpClientOptions;
    unixBrokerClientCache = { path, client: createHttpClient(options) };
  }
  return unixBrokerClientCache.client;
}

async function fetchThroughHttpBroker(
  fetchImpl: WorkerEgressFetch,
  broker: WorkerEgressHttpBrokerConfig,
  targetUrl: string,
  init: RequestInit,
  createHttpClient: WorkerEgressCreateHttpClient,
): Promise<Response> {
  // Everything up to the send below runs in this turn, so one check covers the
  // copy, the header edits and the native call that see the broker token.
  assertNativeRequestProcessing();
  const headers = copyNativeHeaders(readOwnInitField(init, "headers"));
  stripHopByHopHeaders(headers);
  IntrinsicReflectApply(HeadersDelete, headers, ["content-length"]);
  IntrinsicReflectApply(HeadersSet, headers, [BROKER_AUTH_HEADER, broker.token]);
  IntrinsicReflectApply(HeadersSet, headers, [BROKER_TARGET_HEADER, targetUrl]);
  IntrinsicReflectApply(HeadersDelete, headers, [BROKER_RENDER_HEADER]);
  const renderMark = currentRenderMark();
  if (renderMark !== undefined) {
    IntrinsicReflectApply(HeadersSet, headers, [BROKER_RENDER_HEADER, renderMark]);
  }

  const brokerInit = createNativeRequestInit(init, {
    headers,
    redirect: "manual",
    client: broker.path === undefined ? undefined : unixBrokerClient(broker.path, createHttpClient),
  });
  // Indexed, not destructured: see the per-hop send in guardedEgressFetch.
  const brokerArguments = nativeFetchArguments(broker.url, brokerInit);
  const brokerResponse = await chainPrivatePromise(
    fetchImpl(brokerArguments[0], brokerArguments[1]),
    sealHostResponse,
  );
  if (IntrinsicReflectApply(HeadersGet, brokerResponse.headers, [BROKER_ERROR_HEADER]) === "1") {
    let message = "Worker network egress failed";
    try {
      const payload = await brokerResponse.json() as { message?: unknown };
      if (typeof payload.message === "string") message = payload.message;
    } catch {
      // Keep the stable fallback when the broker response is malformed.
    }
    if (brokerResponse.status === 403) throw new WorkerEgressBlockedError(message);
    throw new WorkerEgressFailedError(message);
  }

  const responseHeaders = new NativeHeaders(brokerResponse.headers);
  const contentEncoding = IntrinsicReflectApply(HeadersGet, responseHeaders, [
    BROKER_CONTENT_ENCODING_HEADER,
  ]) as string | null;
  const contentLength = IntrinsicReflectApply(HeadersGet, responseHeaders, [
    BROKER_CONTENT_LENGTH_HEADER,
  ]) as string | null;
  IntrinsicReflectApply(HeadersDelete, responseHeaders, [BROKER_ERROR_HEADER]);
  IntrinsicReflectApply(HeadersDelete, responseHeaders, [BROKER_CONTENT_ENCODING_HEADER]);
  IntrinsicReflectApply(HeadersDelete, responseHeaders, [BROKER_CONTENT_LENGTH_HEADER]);
  if (contentEncoding !== null) {
    IntrinsicReflectApply(HeadersSet, responseHeaders, ["content-encoding", contentEncoding]);
  }
  if (contentLength !== null) {
    IntrinsicReflectApply(HeadersSet, responseHeaders, ["content-length", contentLength]);
  }

  const response = new NativeResponse(brokerResponse.body, {
    status: brokerResponse.status,
    statusText: brokerResponse.statusText,
    headers: responseHeaders,
  });
  bindResponseMetadata(response, targetUrl, false);
  return sealHostResponse(response);
}

/** Dependencies for {@link guardedEgressFetch} (injectable for tests). */
export interface GuardedEgressFetchDeps {
  /** Underlying fetch implementation (defaults to the global `fetch`). */
  fetchImpl?: WorkerEgressFetch;
  /**
   * Trusted DNS-pinned transport replacement. The guard still resolves and
   * validates every address before invoking this seam.
   */
  pinnedFetch?: WorkerEgressPinnedFetch;
  /** Egress options applied to the initial URL and every redirect hop. */
  options?: WorkerEgressGuardOptions;
  /**
   * Optional caller-owned policy applied to the initial URL and every
   * redirect destination before a connection is opened.
   */
  authorizeUrl?: (url: URL) => void | Promise<void>;
  /** Observe each redirect after its guarded destination request succeeds. */
  onRedirect?: (redirect: WorkerEgressRedirect) => void | Promise<void>;
  /** Host check after DNS and before handing this request to the transport. */
  assertBeforeSend?: () => void;
  /** Host-only observer; never sourced from request init or project payloads. */
  onRequestDispatched?: () => void;
  /** Captured runtime primitives used to establish the DNS-pinned tunnel. */
  runtime?: Partial<PinnedEgressRuntime>;
  /** Resolved addresses admitted by an installed test transport. */
  allowedResolvedAddressesForTests?: readonly string[];
  /**
   * Reject a response that did not travel through the DNS-pinned tunnel. On by
   * default; off by default when `fetchImpl` is supplied, since a substitute
   * transport may answer without dialing.
   */
  verifyPinnedRouting?: boolean;
}

/** A request body that can be safely replayed across a body-preserving redirect. */
function isReplayableBody(body: BodyInit | null | undefined): boolean {
  return body == null || typeof body === "string" ||
    body instanceof Uint8Array || body instanceof ArrayBuffer ||
    body instanceof URLSearchParams;
}

/**
 * Egress-checked fetch that re-validates EVERY redirect hop.
 *
 * The platform `fetch` follows 3xx redirects transparently, so checking only the
 * initial URL lets a public host redirect to an internal address (loopback,
 * RFC1918, link-local, cloud metadata) that the guard never sees. This forces
 * `redirect: "manual"` on the underlying fetch and re-runs the egress check on
 * each `Location` before following it. The caller's redirect intent is honored:
 * `manual` returns the redirect unfollowed, `error` throws, `follow` (default)
 * follows manually after re-checking. Credential headers are stripped on a
 * cross-origin hop, matching the platform fetch the guard wraps.
 */
export async function guardedEgressFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  deps: GuardedEgressFetchDeps = {},
): Promise<Response> {
  const doFetch = deps.fetchImpl ?? fetch;
  const verifyPinnedRouting = deps.verifyPinnedRouting ?? deps.fetchImpl === undefined;
  const options = deps.options ?? {};
  let resolvedRuntime: PinnedEgressRuntime | undefined;
  const getRuntime = () => resolvedRuntime ??= getPinnedEgressRuntime(deps.runtime);
  let didRedirect = false;
  let pendingRedirect: WorkerEgressRedirect | undefined;
  const requestInput = isNativeRequest(input) ? input : undefined;

  // Every init field is read as an own property: an inherited getter would
  // run with the caller's init, and its credential headers, as `this`.
  const initRedirect = readOwnInitField(init, "redirect");
  const requestedRedirect: RequestRedirect = initRedirect ??
    (requestInput ? getNativeRequestProperty(requestInput, "redirect") : undefined) ??
    "follow";

  let url = requestInput
    ? getNativeRequestProperty(requestInput, "url")
    : isNativeUrl(input)
    ? getNativeUrlHref(input)
    : String(input);
  let method = (readOwnInitField(init, "method") ??
    (requestInput ? getNativeRequestProperty(requestInput, "method") : "GET")).toUpperCase();
  // Copied with captured iteration, and handed to the native call as a record.
  // Filling a native Headers writes into arrays, so that fill is checked too.
  assertNativeRequestProcessing();
  const headers = copyNativeHeaders(
    readOwnInitField(init, "headers") ??
      (requestInput ? getNativeRequestProperty(requestInput, "headers") : undefined),
  );
  // Following a redirect means resending the body, and a stream cannot replay,
  // so streams are materialized only when redirects are actually followed --
  // otherwise isReplayableBody rejects the hop. Callers that pass
  // `redirect: "error"` or `"manual"` -- every guarded caller today, blob
  // uploads included -- stream straight through rather than holding the whole
  // payload in memory, and never reach the replay check because both modes
  // return or throw first.
  const mayFollowRedirect = requestedRedirect === "follow";
  let body: BodyInit | undefined;
  const initBody = readOwnInitField(init, "body");
  if (initBody != null) {
    body = mayFollowRedirect && initBody instanceof ReadableStream
      ? new Uint8Array(await new NativeResponse(initBody).arrayBuffer())
      : initBody as BodyInit;
  } else if (requestInput && getNativeRequestProperty(requestInput, "body")) {
    body = mayFollowRedirect
      ? new Uint8Array(
        await IntrinsicReflectApply(RequestArrayBuffer, requestInput, []) as ArrayBuffer,
      )
      : getNativeRequestProperty(requestInput, "body") ?? undefined;
  }

  // Preserve request-level options (notably `signal`, so aborts keep working)
  // that would otherwise be dropped when the caller passes a Request object
  // rather than an init bag, and that must persist across every redirect hop.
  const reqInput = requestInput;
  const carryInit: RequestInit = {
    signal: readOwnInitField(init, "signal") ??
      (reqInput ? getNativeRequestProperty(reqInput, "signal") : undefined),
    credentials: readOwnInitField(init, "credentials") ??
      (reqInput ? getOptionalNativeRequestProperty(reqInput, "credentials") : undefined),
    cache: readOwnInitField(init, "cache") ??
      (reqInput ? getOptionalNativeRequestProperty(reqInput, "cache") : undefined),
    mode: readOwnInitField(init, "mode") ??
      (reqInput ? getOptionalNativeRequestProperty(reqInput, "mode") : undefined),
    referrer: readOwnInitField(init, "referrer") ??
      (reqInput ? getOptionalNativeRequestProperty(reqInput, "referrer") : undefined),
    referrerPolicy: readOwnInitField(init, "referrerPolicy") ??
      (reqInput ? getOptionalNativeRequestProperty(reqInput, "referrerPolicy") : undefined),
    keepalive: readOwnInitField(init, "keepalive") ??
      (reqInput ? getOptionalNativeRequestProperty(reqInput, "keepalive") : undefined),
  };

  for (let hop = 0;; hop++) {
    const parsedUrl = new NativeURL(url);
    await deps.authorizeUrl?.(parsedUrl);
    const hostname = getUrlHostname(parsedUrl);
    if (hostname) assertDeclaredHost(hostname, options);
    let tunnel: PinnedSocksTunnel | undefined;
    let client: Deno.HttpClient | undefined;
    let response: Response;
    let pinnedResponse: Promise<Response> | undefined;
    const isNetworkRequest = hostname !== null &&
      (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:");
    // Building this hop's init iterates the credential-bearing headers. The
    // await and URL reads above can run project code, so the check comes after
    // them; the header conversion checks array integrity again itself.
    assertNativeRequestProcessing();
    const requestInit: RequestInit & { duplex?: "half" } = createNativeRequestInit(init, {
      ...carryInit,
      method,
      headers,
      body,
      redirect: "manual",
      // Streaming a request body requires the half-duplex opt-in.
      duplex: body instanceof ReadableStream ? "half" : readOwnInitField(init, "duplex"),
    });

    const timing = beginRequestAttempt(requestInit.signal);
    if (options.httpBroker && isNetworkRequest) {
      deps.assertBeforeSend?.();
      response = await fetchThroughHttpBroker(
        doFetch,
        options.httpBroker,
        url,
        requestInit,
        getRuntime().createHttpClient,
      );
    } else {
      if (hostname && isNetworkRequest) {
        if (options.socksProxy) {
          assertProxyRoutingNotBypassed(hostname, getRuntime());
          client = createSocksHttpClient(options.socksProxy, getRuntime().createHttpClient);
        } else {
          const addresses = await resolveWorkerHostEgressAddresses(
            hostname,
            options,
            requestInit.signal ?? undefined,
            deps.allowedResolvedAddressesForTests,
          );
          const port = parsedUrl.port
            ? Number.parseInt(parsedUrl.port, 10)
            : parsedUrl.protocol === "https:"
            ? 443
            : 80;
          if (deps.pinnedFetch || (isNode || isBun) && deps.runtime === undefined) {
            const pinnedFetch = deps.pinnedFetch ?? fetchWithPinnedAddresses;
            pinnedResponse = chainPrivatePromise(
              resolvePrivatePromise(),
              () => {
                deps.assertBeforeSend?.();
                // Checked in the same turn as the call, after the last await.
                assertNativeRequestProcessing();
                return chainPrivatePromise(
                  pinnedFetch(
                    parsedUrl,
                    addresses,
                    requestInit,
                    undefined,
                    timing
                      ? () => {
                        timing.dispatched();
                        deps.onRequestDispatched?.();
                      }
                      : deps.onRequestDispatched,
                    deps.assertBeforeSend,
                  ),
                  sealHostResponse,
                );
              },
            );
          } else {
            assertProxyRoutingNotBypassed(hostname, getRuntime());
            tunnel = startPinnedSocksTunnel(hostname, addresses, port, getRuntime(), timing);
            client = tunnel.client;
          }
        }
      }

      const pendingResponse = pinnedResponse ??
        chainPrivatePromise(resolvePrivatePromise(), () => {
          deps.assertBeforeSend?.();
          assertNativeRequestProcessing();
          // Indexed, not destructured: destructuring runs Array.prototype's
          // iterator over a tuple that holds the credential-bearing init.
          const fetchArguments = nativeFetchArguments(
            url,
            client ? createNativeRequestInit(requestInit, { client }) : requestInit,
          );
          const response = doFetch(fetchArguments[0], fetchArguments[1]);
          timing?.dispatched(tunnel !== undefined);
          deps.onRequestDispatched?.();
          return chainPrivatePromise(response, sealHostResponse);
        });
      try {
        response = await waitForOperation(pendingResponse, requestInit.signal ?? undefined);
        timing?.headers();
        // The SOCKS handshake precedes any response bytes, so a response from
        // an unclaimed tunnel came from somewhere else. The catch below
        // cancels its body.
        if (tunnel && verifyPinnedRouting && !tunnel.wasClaimed()) {
          throw new WorkerEgressBlockedError(
            "Worker network egress blocked: the response did not arrive through the egress proxy",
          );
        }
      } catch (error) {
        tunnel?.abort();
        // A non-cooperative fetch can resolve after the request has already
        // timed out. Its body is no longer observable, so release it without
        // keeping the listener/client alive for the late result.
        void chainPrivatePromise(
          pendingResponse,
          (lateResponse) => lateResponse.body?.cancel().catch(() => undefined),
          () => undefined,
        );
        throw error;
      } finally {
        client?.close();
        tunnel?.closeListener();
      }
    }

    if (pendingRedirect) {
      const followedRedirect = pendingRedirect;
      pendingRedirect = undefined;
      try {
        await deps.onRedirect?.(followedRedirect);
      } catch (error) {
        await response.body?.cancel().catch(() => undefined);
        throw error;
      }
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      bindResponseMetadata(response, url, didRedirect);
      return response;
    }
    const location = response.headers.get("location");
    if (!location) return response;
    if (requestedRedirect === "manual") return response;
    if (requestedRedirect === "error") {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkerEgressBlockedError(
        "Worker egress: unexpected redirect with redirect mode 'error'",
      );
    }
    if (hop >= MAX_EGRESS_REDIRECTS) {
      await response.body?.cancel().catch(() => undefined);
      throw new WorkerEgressBlockedError(
        "Worker network egress blocked: exceeded maximum redirect count",
      );
    }

    await response.body?.cancel().catch(() => undefined);

    const nextUrl = new NativeURL(location, url);
    // Only follow redirects to http(s). The platform fetch treats a redirect to
    // any other scheme as a network error; following e.g. file:// here would let
    // an attacker-controlled redirect turn a network fetch into a local file
    // read, since assertWorkerEgressAllowed no-ops for hostless (non-network)
    // URLs.
    if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
      throw new WorkerEgressBlockedError(
        `Worker network egress blocked: redirect to non-http(s) scheme ${nextUrl.protocol}`,
      );
    }
    pendingRedirect = {
      status: response.status,
      fromUrl: parsedUrl,
      toUrl: nextUrl,
    };
    // Every value the header edits depend on is read first: the URL and
    // Response getters are live prototype members project code can replace,
    // and must not run between the check and the edits.
    const crossOrigin = getNativeUrlOrigin(nextUrl) !== getNativeUrlOrigin(new NativeURL(url));
    const nextHref = getNativeUrlHref(nextUrl);
    const status = response.status;
    // Standard fetch redirect method/body rules: 301/302 downgrade POST, while
    // 303 downgrades every method except GET and HEAD. 307/308 always preserve.
    const downgrades = ((status === 301 || status === 302) && method === "POST") ||
      (status === 303 && method !== "GET" && method !== "HEAD");
    // Deleting a header splices the native list, which hands the removed entry
    // to the array species: check right before the edits, which use indexed
    // loops rather than a patchable array iterator.
    assertNativeRequestProcessing();
    // Cross-origin redirect: strip credential-bearing headers, matching the
    // platform fetch this guard replaces, so a redirect target cannot receive
    // the caller's Authorization/Cookie.
    if (crossOrigin) {
      for (let index = 0; index < CROSS_ORIGIN_CREDENTIAL_HEADERS.length; index++) {
        IntrinsicReflectApply(HeadersDelete, headers, [CROSS_ORIGIN_CREDENTIAL_HEADERS[index]]);
      }
    }
    if (downgrades) {
      for (let index = 0; index < BODY_HEADERS.length; index++) {
        IntrinsicReflectApply(HeadersDelete, headers, [BODY_HEADERS[index]]);
      }
    }
    url = nextHref;
    didRedirect = true;

    if (downgrades) {
      method = "GET";
      body = undefined;
    } else if (!isReplayableBody(body)) {
      throw new WorkerEgressBlockedError(
        "Worker network egress blocked: cannot safely follow a body-preserving redirect",
      );
    }
  }
}

export interface WorkerEgressBrokerConfig {
  socksProxy: WorkerEgressSocksProxyConfig;
  httpBroker: WorkerEgressHttpBrokerConfig;
  netAllowlist: string[];
  /** Socket files the worker must be able to read and write; empty for TCP. */
  socketPaths: string[];
}

export interface WorkerEgressBroker {
  config: WorkerEgressBrokerConfig;
  close(): void;
  /** Resolves after both listeners and every admitted request have stopped. */
  closed: Promise<void>;
}

interface BrokerRequestLease {
  readonly signal: AbortSignal;
  readonly completion: Promise<void>;
  setBodyCancel(cancel: () => Promise<void>): void;
  release(): void;
  abort(reason: Error): void;
}

function createBrokerRequestLease(onRelease: () => void): BrokerRequestLease {
  const controller = new AbortController();
  const { promise: completion, resolve } = Promise.withResolvers<void>();
  let bodyCancel: (() => Promise<void>) | undefined;
  let released = false;

  const release = () => {
    if (released) return;
    released = true;
    bodyCancel = undefined;
    onRelease();
    resolve();
  };

  return {
    signal: controller.signal,
    completion,
    setBodyCancel(cancel) {
      if (released) {
        void cancel().catch(() => undefined);
        return;
      }
      bodyCancel = cancel;
    },
    release,
    abort(reason) {
      if (!controller.signal.aborted) controller.abort(reason);
      if (bodyCancel) {
        void bodyCancel().then(release, release);
      }
    },
  };
}

function holdBrokerResponse(
  response: Response,
  lease: BrokerRequestLease,
): Response {
  if (!response.body) {
    lease.release();
    return response;
  }

  const reader = response.body.getReader();
  lease.setBodyCancel(() => reader.cancel(new Error("Worker egress broker closed")));

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          lease.release();
          controller.close();
          return;
        }
        controller.enqueue(result.value);
      } catch (error) {
        lease.release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        lease.release();
      }
    },
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function brokerErrorResponse(message: string, status: number): Response {
  return Response.json(
    { message },
    { status, headers: { [BROKER_ERROR_HEADER]: "1" } },
  );
}

export function startWorkerEgressBroker(
  options: WorkerEgressGuardOptions = {},
  runtimeOverride?: Partial<PinnedEgressRuntime>,
  transport: WorkerEgressBrokerTransport = "tcp",
  /**
   * An existing private directory for the socket files of a "unix" broker. The
   * caller owns it and removes it; without one the broker makes its own.
   */
  socketDirectoryOverride?: string,
  /** Set for a worker that gets provisional renders. It must use socket files. */
  renderGate?: ProvisionalRenderGate,
  nameToolCall?: NameToolCall,
): WorkerEgressBroker {
  const runtime = getPinnedEgressRuntime(runtimeOverride);
  const deno = getDenoRuntime();
  if (!deno?.serve) {
    throw new Error("Worker egress broker requires the Deno HTTP server");
  }

  // Socket files live in a directory only this process's user can enter. It
  // is removed once both listeners have stopped.
  const socketDirectory = transport === "unix"
    ? socketDirectoryOverride ?? deno.makeTempDirSync({ prefix: "vf-egress-" })
    : undefined;
  const removeSocketDirectory = () => {
    if (socketDirectory === undefined) return;
    if (socketDirectoryOverride !== undefined) {
      // The owner of the directory removes it; only the sockets are ours.
      for (const name of ["http.sock", "socks.sock"]) {
        try {
          deno.removeSync(`${socketDirectory}/${name}`);
        } catch {
          // Already gone.
        }
      }
      return;
    }
    try {
      deno.removeSync(socketDirectory, { recursive: true });
    } catch {
      // Already gone.
    }
  };
  const httpSocketPath = socketDirectory === undefined ? undefined : `${socketDirectory}/http.sock`;
  const socksSocketPath = socketDirectory === undefined
    ? undefined
    : `${socketDirectory}/socks.sock`;

  // The broker's own fetches leave through `socks` on loopback, because
  // Deno's HTTP client reaches a SOCKS proxy only over TCP. A worker on socket
  // files gets a second listener and never learns the loopback credentials.
  let socks: WorkerEgressSocksProxy;
  let workerSocks: WorkerEgressSocksProxy;
  try {
    socks = startWorkerEgressSocksProxy(options, runtime);
    try {
      workerSocks = socksSocketPath === undefined
        ? socks
        : startWorkerEgressSocksProxy(options, runtime, socksSocketPath, renderGate);
    } catch (error) {
      socks.close();
      throw error;
    }
  } catch (error) {
    removeSocketDirectory();
    throw error;
  }
  const closeSocks = () => {
    socks.close();
    workerSocks.close();
  };
  const socksClosed = Promise.all([socks.closed, workerSocks.closed]);
  const token = randomCredential();
  const tokenBytes = new TextEncoder().encode(token);
  const controller = new AbortController();
  const fetchImpl = globalThis.fetch.bind(globalThis);
  const activeRequests = new Set<BrokerRequestLease>();
  let open = true;

  const hasToken = (request: Request) =>
    constantTimeEqual(
      new TextEncoder().encode(request.headers.get(BROKER_AUTH_HEADER) ?? ""),
      tokenBytes,
    );
  const renderAdmits = (request: Request) =>
    renderGate?.admitsRequest(request.method, request.headers.get(BROKER_RENDER_HEADER)) ?? true;

  const handleAdmittedRequest = async (
    request: Request,
    signal: AbortSignal,
    ended: Promise<void>,
  ): Promise<Response> => {
    if (!hasToken(request)) {
      return brokerErrorResponse(
        "Worker network egress broker authentication failed",
        403,
      );
    }
    if (!renderAdmits(request)) return brokerErrorResponse(PROVISIONAL_REQUEST_REFUSED, 403);
    renderGate?.trackWrite(request.method, ended);

    const target = request.headers.get(BROKER_TARGET_HEADER);
    let targetUrl: URL;
    try {
      targetUrl = new URL(target ?? "");
      if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") throw new Error();
    } catch {
      return brokerErrorResponse(
        "Worker network egress blocked: invalid broker target",
        400,
      );
    }

    const headers = new Headers(request.headers);
    headers.delete(BROKER_AUTH_HEADER);
    headers.delete(BROKER_TARGET_HEADER);
    headers.delete(BROKER_RENDER_HEADER);
    headers.delete(BROKER_ERROR_HEADER);
    headers.delete(BROKER_CONTENT_ENCODING_HEADER);
    headers.delete(BROKER_CONTENT_LENGTH_HEADER);
    headers.delete("content-length");
    stripHopByHopHeaders(headers);
    headers.delete(REGISTERED_TOOL_CALL_HEADER);
    headers.delete(ENCLOSING_TOOL_CALL_HEADER);
    const toolCall = nameToolCall?.(targetUrl);
    if (toolCall !== undefined) headers.set(ENCLOSING_TOOL_CALL_HEADER, toolCall);

    try {
      const response = await guardedEgressFetch(
        targetUrl,
        {
          method: request.method,
          headers,
          body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
          redirect: "manual",
          signal,
        },
        {
          fetchImpl,
          options: {
            ...options,
            httpBroker: undefined,
            socksProxy: socks.config,
          },
          runtime,
        },
      );

      const responseHeaders = new Headers(response.headers);
      const contentEncoding = responseHeaders.get("content-encoding");
      const contentLength = responseHeaders.get("content-length");
      responseHeaders.delete(BROKER_AUTH_HEADER);
      responseHeaders.delete(BROKER_TARGET_HEADER);
      responseHeaders.delete(BROKER_ERROR_HEADER);
      responseHeaders.delete(BROKER_CONTENT_ENCODING_HEADER);
      responseHeaders.delete(BROKER_CONTENT_LENGTH_HEADER);
      responseHeaders.delete("content-encoding");
      responseHeaders.delete("content-length");
      stripHopByHopHeaders(responseHeaders);
      if (contentEncoding !== null) {
        responseHeaders.set(BROKER_CONTENT_ENCODING_HEADER, contentEncoding);
      }
      if (contentLength !== null) {
        responseHeaders.set(BROKER_CONTENT_LENGTH_HEADER, contentLength);
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      if (error instanceof WorkerEgressBlockedError) return brokerErrorResponse(error.message, 403);
      // The proxy hop does not say why it ended a connection, so check the target again.
      const refused = await resolveWorkerHostEgressAddresses(targetUrl.hostname, options, signal)
        .then(() => false, (reason) => reason instanceof WorkerEgressBlockedError);
      return brokerErrorResponse("Worker network egress blocked or failed", refused ? 403 : 502);
    }
  };

  const runAdmittedRequest = async (
    request: Request,
    lease: BrokerRequestLease,
  ): Promise<Response> => {
    try {
      const signal = AbortSignal.any([
        request.signal,
        controller.signal,
        lease.signal,
      ]);
      const response = await handleAdmittedRequest(request, signal, lease.completion);
      if (lease.signal.aborted || controller.signal.aborted) {
        await response.body?.cancel().catch(() => undefined);
        lease.release();
        return brokerErrorResponse("Worker egress broker closed", 503);
      }
      return holdBrokerResponse(response, lease);
    } catch {
      lease.release();
      return brokerErrorResponse("Worker network egress blocked or failed", 502);
    }
  };

  const handler = (request: Request): Response | Promise<Response> => {
    if (!open) {
      return brokerErrorResponse("Worker egress broker closed", 503);
    }
    if (activeRequests.size >= MAX_WORKER_EGRESS_BROKER_REQUESTS) {
      // A request dropped here must not go unnoticed by its undecided render either.
      if (renderGate && hasToken(request)) renderAdmits(request);
      return brokerErrorResponse(
        "Worker network egress blocked: broker request admission limit reached",
        429,
      );
    }

    const lease = createBrokerRequestLease(() => activeRequests.delete(lease));
    activeRequests.add(lease);
    return runAdmittedRequest(request, lease);
  };

  let server: Deno.HttpServer<Deno.NetAddr> | Deno.HttpServer<Deno.UnixAddr>;
  let httpBroker: WorkerEgressHttpBrokerConfig;
  let netAllowlist: string[];
  try {
    if (httpSocketPath === undefined || socksSocketPath === undefined) {
      const tcpServer = deno.serve(
        { hostname: "127.0.0.1", port: 0, signal: controller.signal, onListen() {} },
        handler,
      );
      server = tcpServer;
      httpBroker = { url: `http://127.0.0.1:${tcpServer.addr.port}/fetch`, token };
      netAllowlist = [
        `${socks.config.hostname}:${socks.config.port}`,
        `127.0.0.1:${tcpServer.addr.port}`,
      ];
    } else {
      server = deno.serve(
        { path: httpSocketPath, signal: controller.signal, onListen() {} },
        handler,
      );
      httpBroker = { url: `http://${UNIX_BROKER_HOST}/fetch`, token, path: httpSocketPath };
      netAllowlist = [
        `unix:${socksSocketPath}`,
        `unix:${httpSocketPath}`,
        `${UNIX_BROKER_HOST}:80`,
      ];
    }
  } catch (error) {
    closeSocks();
    void socksClosed.then(removeSocketDirectory, removeSocketDirectory);
    throw error;
  }
  const close = () => {
    if (!open) return;
    open = false;
    const reason = new Error("Worker egress broker closed");
    controller.abort(reason);
    for (const request of activeRequests) request.abort(reason);
    closeSocks();
  };
  const serverFinished = server.finished;
  const closed = (async () => {
    let serverFailed = false;
    let serverError: unknown;
    try {
      await serverFinished;
    } catch (error) {
      serverFailed = true;
      serverError = error;
    }
    close();
    await Promise.all([...activeRequests].map((request) => request.completion));
    await socksClosed;
    removeSocketDirectory();
    if (serverFailed) throw serverError;
  })();
  return {
    config: {
      socksProxy: workerSocks.config,
      httpBroker,
      netAllowlist,
      socketPaths: httpSocketPath === undefined || socksSocketPath === undefined
        ? []
        : [httpSocketPath, socksSocketPath],
    },
    close,
    closed,
  };
}

export async function guardedWorkerConnect(
  connectOptions: Deno.ConnectOptions,
  options: WorkerEgressGuardOptions = {},
  runtimeOverride?: Partial<PinnedEgressRuntime>,
): Promise<Deno.TcpConn> {
  const hostname = connectOptions.hostname ?? "127.0.0.1";
  assertDeclaredHost(hostname, options);
  const runtime = getPinnedEgressRuntime(runtimeOverride);
  if (options.socksProxy) {
    return await connectThroughWorkerEgressProxy(
      hostname,
      connectOptions.port,
      options.socksProxy,
      runtime,
      connectOptions.signal,
    );
  }

  const signal = connectOptions.signal ?? new AbortController().signal;
  const addresses = await resolveWorkerHostEgressAddresses(hostname, options, signal);
  return await connectFirstAddress(
    addresses,
    connectOptions.port,
    runtime.connect,
    signal,
  );
}

export async function guardedWorkerConnectTls(
  connectOptions: Deno.ConnectTlsOptions | (Deno.ConnectTlsOptions & Deno.TlsCertifiedKeyPem),
  options: WorkerEgressGuardOptions = {},
  runtimeOverride?: Partial<PinnedEgressRuntime>,
): Promise<Deno.TlsConn> {
  if ("cert" in connectOptions || "key" in connectOptions) {
    throw new WorkerEgressBlockedError(
      "Worker network egress blocked: client certificates are unavailable on the guarded raw TLS transport",
    );
  }

  if (options.socksProxy?.path !== undefined) {
    // Deno upgrades only a TCP connection to TLS, and this proxy is a socket file.
    throw new WorkerEgressBlockedError(
      "Worker network egress blocked: raw TLS connections are unavailable in this runner",
    );
  }

  const hostname = connectOptions.hostname ?? "127.0.0.1";
  assertDeclaredHost(hostname, options);
  const runtime = getPinnedEgressRuntime(runtimeOverride);
  let connection: Deno.TcpConn;
  if (options.socksProxy) {
    connection = await connectThroughWorkerEgressProxy(
      hostname,
      connectOptions.port,
      options.socksProxy,
      runtime,
    );
  } else {
    const addresses = await resolveWorkerHostEgressAddresses(hostname, options);
    connection = await connectFirstAddress(
      addresses,
      connectOptions.port,
      runtime.connect,
      new AbortController().signal,
    );
  }

  try {
    return await runtime.startTls(connection, {
      hostname,
      caCerts: connectOptions.caCerts,
      alpnProtocols: connectOptions.alpnProtocols,
      unsafelyDisableHostnameVerification: connectOptions.unsafelyDisableHostnameVerification,
    });
  } catch (error) {
    safeClose(connection);
    throw error;
  }
}

let workerEgressFetch: typeof fetch | undefined;

/** The guarded `fetch` of a project worker, also after project code replaced the global one. */
export function getWorkerEgressFetch(): typeof fetch | undefined {
  return workerEgressFetch;
}

export function installWorkerEgressGuard(
  options: InstalledWorkerEgressGuardOptions,
): void {
  const globalRecord = globalThis as typeof globalThis & Record<PropertyKey, unknown>;
  if (globalRecord[guardInstalled]) return;
  if (typeof options.allowInternalEgress !== "boolean") {
    throw new TypeError("Worker egress allowInternalEgress must be a boolean");
  }

  const runtime = getPinnedEgressRuntime();
  const baseOptions = {
    ...options,
    allowedInternalHosts: options.allowedInternalHosts ?? getAllowedInternalHosts(),
    ...(options.allowedExternalHosts !== undefined
      ? { allowedExternalHosts: Object.freeze([...options.allowedExternalHosts]) }
      : {}),
  };

  const originalFetch = globalThis.fetch.bind(globalThis);
  const fetchWrapper = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    // guardedEgressFetch checks the initial URL and re-checks every redirect hop,
    // so a public host cannot redirect into an internal address.
    return await guardedEgressFetch(input, init, {
      fetchImpl: originalFetch,
      options: baseOptions,
      runtime,
      verifyPinnedRouting: true,
    });
  };
  Object.defineProperty(fetchWrapper, guardedFetch, { value: true });
  globalThis.fetch = fetchWrapper as typeof fetch;
  workerEgressFetch = fetchWrapper as typeof fetch;

  if (typeof Deno.connect === "function") {
    const connectWrapper = async (options: unknown): Promise<Deno.TcpConn> => {
      const hostname = getConnectHostname(options);
      if (!hostname || !isObject(options)) {
        throw new WorkerEgressBlockedError(
          "Worker network egress blocked: only guarded TCP connections are available",
        );
      }
      return await guardedWorkerConnect(
        options as Deno.ConnectOptions & Record<PropertyKey, unknown>,
        baseOptions,
        runtime,
      );
    };
    Object.defineProperty(connectWrapper, guardedConnect, { value: true });
    Deno.connect = connectWrapper as typeof Deno.connect;
  }

  if (typeof Deno.connectTls === "function") {
    const connectTlsWrapper = async (
      options: Parameters<typeof Deno.connectTls>[0],
    ): ReturnType<typeof Deno.connectTls> => {
      return await guardedWorkerConnectTls(options, baseOptions, runtime);
    };
    Object.defineProperty(connectTlsWrapper, guardedConnectTls, { value: true });
    Deno.connectTls = connectTlsWrapper as typeof Deno.connectTls;
  }

  globalRecord[guardInstalled] = true;
}
