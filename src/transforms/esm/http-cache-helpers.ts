/**
 * URL validation, normalization, and resolution utilities for HTTP module caching.
 *
 * @module transforms/esm/http-cache-helpers
 */

import { isAbsolute, join, normalize } from "#veryfront/compat/path/index.ts";
import { cwd } from "#veryfront/platform/compat/process.ts";
import {
  primordialArrayFilter as arrayFilter,
  primordialArrayJoin as arrayJoin,
  primordialArrayMap as arrayMap,
  primordialArrayPush as arrayPush,
  primordialArraySort as arraySort,
} from "#veryfront/platform/compat/primordials/array.ts";
import { rendererLogger } from "#veryfront/utils";
import { resolveImport } from "#veryfront/modules/import-map/resolver.ts";
import type { ImportMapConfig } from "#veryfront/modules/import-map/types.ts";
import type { TransformProgressListener } from "#veryfront/transforms/progress.ts";
import { buildEsmShUrl } from "../import-rewriter/url-builder.ts";
import { parseBarePackageSpecifier } from "../shared/package-specifier.ts";
import { DEFAULT_REACT_VERSION, getReactImportMap } from "./react-cdn.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { VERSION } from "#veryfront/utils/version-constant.ts";
import { canonicalizeServerExternalPackages } from "#veryfront/config/server-external-packages.ts";
import {
  captureLocalReactPeers,
  getLocalReactPath,
  type LocalReactPeerSnapshot,
  resolveInstalledReactRange,
} from "#veryfront/platform/compat/react-paths.ts";
import { runtimeKind } from "#veryfront/platform/compat/runtime.ts";

const logger = rendererLogger.component("http-cache");
const ArrayIncludes = Array.prototype.includes;
const EncodeURIComponent = encodeURIComponent;
const JSONStringify = JSON.stringify;
const IntrinsicURL = URL;
const IntrinsicURLSearchParams = URLSearchParams;
const ObjectDefineProperty = Object.defineProperty;
const ObjectEntries = Object.entries;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const RegExpExec = RegExp.prototype.exec;
const ReflectApply = Reflect.apply;
const StringIncludes = String.prototype.includes;
const StringIndexOf = String.prototype.indexOf;
const StringReplace = String.prototype.replace;
const StringSlice = String.prototype.slice;
const StringSplit = String.prototype.split;
const StringStartsWith = String.prototype.startsWith;
const TextDecoderDecode = TextDecoder.prototype.decode;
const TextEncoderEncode = TextEncoder.prototype.encode;
const URLSearchGet = ObjectGetOwnPropertyDescriptor(IntrinsicURL.prototype, "search")!.get!;
const URLSearchSet = ObjectGetOwnPropertyDescriptor(IntrinsicURL.prototype, "search")!.set!;
const URLHostnameGet = ObjectGetOwnPropertyDescriptor(
  IntrinsicURL.prototype,
  "hostname",
)!.get!;
const URLOriginGet = ObjectGetOwnPropertyDescriptor(IntrinsicURL.prototype, "origin")!.get!;
const URLPathnameGet = ObjectGetOwnPropertyDescriptor(
  IntrinsicURL.prototype,
  "pathname",
)!.get!;
const URLPathnameSet = ObjectGetOwnPropertyDescriptor(
  IntrinsicURL.prototype,
  "pathname",
)!.set!;
const URLSearchParamsGet = ObjectGetOwnPropertyDescriptor(
  IntrinsicURL.prototype,
  "searchParams",
)!.get!;
const URLToString = IntrinsicURL.prototype.toString;
const URLSearchParamsGetValue = IntrinsicURLSearchParams.prototype.get;
const URLSearchParamsHas = IntrinsicURLSearchParams.prototype.has;
const URLSearchParamsAppend = IntrinsicURLSearchParams.prototype.append;
const URLSearchParamsSetValue = IntrinsicURLSearchParams.prototype.set;
const URLSearchParamsSort = IntrinsicURLSearchParams.prototype.sort;
const URLSearchParamsToString = IntrinsicURLSearchParams.prototype.toString;
const Uint8ArraySubarray = Uint8Array.prototype.subarray;
const queryTextDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
const queryTextEncoder = new TextEncoder();

function getURLHostname(url: URL): string {
  return ReflectApply(URLHostnameGet, url, []);
}

function getURLOrigin(url: URL): string {
  return ReflectApply(URLOriginGet, url, []);
}

function getURLPathname(url: URL): string {
  return ReflectApply(URLPathnameGet, url, []);
}

function setURLPathname(url: URL, pathname: string): void {
  ReflectApply(URLPathnameSet, url, [pathname]);
}

function getURLSearchParams(url: URL): URLSearchParams {
  return ReflectApply(URLSearchParamsGet, url, []);
}

function stringifyURL(url: URL): string {
  return ReflectApply(URLToString, url, []);
}

function getURLSearch(url: URL): string {
  return ReflectApply(URLSearchGet, url, []);
}

function setURLSearch(url: URL, search: string): void {
  ReflectApply(URLSearchSet, url, [search]);
}

function getURLSearchParam(searchParams: URLSearchParams, name: string): string | null {
  return ReflectApply(URLSearchParamsGetValue, searchParams, [name]);
}

function hasURLSearchParam(searchParams: URLSearchParams, name: string): boolean {
  return ReflectApply(URLSearchParamsHas, searchParams, [name]);
}

function setURLSearchParam(searchParams: URLSearchParams, name: string, value: string): void {
  ReflectApply(URLSearchParamsSetValue, searchParams, [name, value]);
}

function sortURLSearchParams(searchParams: URLSearchParams): void {
  ReflectApply(URLSearchParamsSort, searchParams, []);
}

function stringifyURLSearchParams(searchParams: URLSearchParams): string {
  return ReflectApply(URLSearchParamsToString, searchParams, []);
}

function arrayIncludesValue<T>(values: readonly T[], value: T): boolean {
  return ReflectApply(ArrayIncludes, values, [value]);
}

function execRegExp(pattern: RegExp, value: string): RegExpExecArray | null {
  return ReflectApply(RegExpExec, pattern, [value]);
}

function testRegExp(pattern: RegExp, value: string): boolean {
  return execRegExp(pattern, value) !== null;
}

function stringIncludes(value: string, search: string): boolean {
  return ReflectApply(StringIncludes, value, [search]);
}

function stringIndexOf(value: string, search: string): number {
  return ReflectApply(StringIndexOf, value, [search]);
}

function stringReplace(value: string, search: string, replacement: string): string {
  return ReflectApply(StringReplace, value, [search, replacement]);
}

function stringSlice(value: string, start: number, end?: number): string {
  return ReflectApply(StringSlice, value, end === undefined ? [start] : [start, end]);
}

function stringSplit(value: string, separator: string): string[] {
  return ReflectApply(StringSplit, value, [separator]);
}

function stringStartsWith(value: string, search: string): boolean {
  return ReflectApply(StringStartsWith, value, [search]);
}

function decodeHexDigit(byte: number): number {
  if (byte >= 48 && byte <= 57) return byte - 48;
  if (byte >= 65 && byte <= 70) return byte - 55;
  if (byte >= 97 && byte <= 102) return byte - 87;
  return -1;
}

function decodeQueryComponent(value: string): string {
  const input = ReflectApply(TextEncoderEncode, queryTextEncoder, [value]) as Uint8Array;
  const output = new Uint8Array(input.length);
  let outputIndex = 0;

  for (let inputIndex = 0; inputIndex < input.length; inputIndex++) {
    const byte = input[inputIndex]!;
    if (byte === 43) {
      output[outputIndex++] = 32;
      continue;
    }
    if (byte === 37 && inputIndex + 2 < input.length) {
      const high = decodeHexDigit(input[inputIndex + 1]!);
      const low = decodeHexDigit(input[inputIndex + 2]!);
      if (high >= 0 && low >= 0) {
        output[outputIndex++] = (high << 4) | low;
        inputIndex += 2;
        continue;
      }
    }
    output[outputIndex++] = byte;
  }

  const decoded = ReflectApply(Uint8ArraySubarray, output, [0, outputIndex]) as Uint8Array;
  return ReflectApply(TextDecoderDecode, queryTextDecoder, [decoded]);
}

function parseURLSearchParams(url: URL): URLSearchParams {
  const search = getURLSearch(url);
  const searchParams = new IntrinsicURLSearchParams();
  if (search.length <= 1) return searchParams;

  const parts = stringSplit(stringSlice(search, 1), "&");
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (part.length === 0) continue;
    const separatorIndex = stringIndexOf(part, "=");
    const name = separatorIndex < 0 ? part : stringSlice(part, 0, separatorIndex);
    const value = separatorIndex < 0 ? "" : stringSlice(part, separatorIndex + 1);
    ReflectApply(URLSearchParamsAppend, searchParams, [
      decodeQueryComponent(name),
      decodeQueryComponent(value),
    ]);
  }
  return searchParams;
}

function writeURLSearchParams(url: URL, searchParams: URLSearchParams): void {
  setURLSearch(url, stringifyURLSearchParams(searchParams));
}

function decodeEncodedCommas(value: string): string {
  let decoded = "";
  let index = 0;
  while (index < value.length) {
    if (
      value[index] === "%" && value[index + 1] === "2" &&
      (value[index + 2] === "C" || value[index + 2] === "c")
    ) {
      decoded += ",";
      index += 3;
      continue;
    }
    decoded += value[index];
    index++;
  }
  return decoded;
}

/**
 * Cache interface for dependency injection (matches LRU essential methods).
 */
export interface HttpCacheLike<K, V> {
  get(key: K): V | undefined;
  set(key: K, value: V): void;
  delete(key: K): void;
}

/**
 * Set interface for dependency injection.
 */
export interface SetLike<T> {
  has(value: T): boolean;
  add(value: T): this;
  delete(value: T): boolean;
}

export type CacheOptions = {
  cacheDir: string;
  importMap: ImportMapConfig;
  /** React version to use for esm.sh URLs (defaults to DEFAULT_REACT_VERSION) */
  reactVersion?: string;
  /** Use framework peers only for host SSR, never a captured render graph. */
  localReact?: boolean;
  reactPeers?: LocalReactPeerSnapshot;
  /** Bare npm package roots that the runtime resolves without bundling. */
  serverExternalPackages?: readonly string[];
  /** Absolute request origin used to identify same-origin module-server URLs. */
  moduleServerOrigin?: string;
  /** Request-scoped dependency-pinning state used to isolate module-server URLs. */
  dependencyPinningCacheKey?: string;
  /** Cancels request-scoped fetch, rewrite, and cache work. */
  abortSignal?: AbortSignal;
  /** Reports completed remote-module fetches as idle-deadline heartbeats. */
  onProgress?: TransformProgressListener;
  /** Set to false when the caller does not use the returned bundle manifest ID. */
  recordManifest?: boolean;
};

export type HttpCacheIdentityOptions = Pick<
  CacheOptions,
  "importMap" | "reactVersion" | "serverExternalPackages" | "localReact" | "reactPeers"
>;

export interface HttpCacheIdentityMetadata extends HttpCacheIdentityOptions {
  url: string;
  /** SHA-256 key for the shared distributed-cache import-map record. */
  importMapFingerprint?: string;
}

export interface EffectiveHttpCacheRequest<
  T extends HttpCacheIdentityOptions = HttpCacheIdentityOptions,
> {
  url: string;
  options: T;
}

interface HttpCacheRequestIdentityContext {
  importMapFingerprint?: Promise<string>;
  canonicalReactImportMapFingerprint?: Promise<string>;
}

const HTTP_CACHE_REQUEST_IDENTITY_CONTEXT = Symbol("http-cache-request-identity-context");
const HTTP_MODULE_REQUEST_FINGERPRINT_NAMESPACE = "veryfront:http-module-request:v1";

type HttpCacheRequestIdentityCarrier = {
  [HTTP_CACHE_REQUEST_IDENTITY_CONTEXT]?: HttpCacheRequestIdentityContext;
};

function compareImportMapKeys(left: [string, string], right: [string, string]): number {
  return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
}

const HTTP_IMPORT_MAP_FINGERPRINT_NAMESPACE = "veryfront:http-import-map:v2";
// Cached bundles are framework output, and `veryfront serve` keeps them across
// restarts, so a framework upgrade must not reuse bundles an older release built.
const HTTP_CACHE_IDENTITY_NAMESPACE = `veryfront:http-module:v2@${VERSION}`;
const HTTP_CACHE_EXTERNAL_IDENTITY_NAMESPACE = `veryfront:http-module:v3@${VERSION}`;
// Only reuse bundles whose source comment is set by the cache writer.
const HTTP_CACHE_FILE_HASH_NAMESPACE = "veryfront:http-module-file:v3";

/** Build an order-independent fingerprint covering imports and scoped imports. */
export function fingerprintImportMap(importMap: ImportMapConfig): Promise<string> {
  const imports = arraySort(ObjectEntries(importMap.imports ?? {}), compareImportMapKeys);
  const sortedScopes = arraySort(
    ObjectEntries(importMap.scopes ?? {}),
    ([left], [right]) => left < right ? -1 : left > right ? 1 : 0,
  );
  const scopes = arrayMap(
    sortedScopes,
    ([scope, scopedImports]) =>
      [
        scope,
        arraySort(ObjectEntries(scopedImports), compareImportMapKeys),
      ] as const,
  );

  // Serialize only string primitives. JSON.stringify on arrays/objects still
  // consults inherited toJSON hooks even when the intrinsic function itself
  // was captured, which would let project code collapse distinct maps onto a
  // shared cache identity.
  // Preserve the established JSON byte format exactly so this hardening does
  // not invalidate every persisted HTTP module cache entry on deployment.
  let canonical = `${HTTP_IMPORT_MAP_FINGERPRINT_NAMESPACE}\0{"imports":[`;
  for (let index = 0; index < imports.length; index++) {
    const [key, value] = imports[index]!;
    if (index > 0) canonical += ",";
    canonical += `[${JSONStringify(key)},${JSONStringify(value)}]`;
  }
  canonical += `],"scopes":[`;
  for (let scopeIndex = 0; scopeIndex < scopes.length; scopeIndex++) {
    const [scope, mappings] = scopes[scopeIndex] as [string, Array<[string, string]>];
    if (scopeIndex > 0) canonical += ",";
    canonical += `[${JSONStringify(scope)},[`;
    for (let mappingIndex = 0; mappingIndex < mappings.length; mappingIndex++) {
      const [key, value] = mappings[mappingIndex]!;
      if (mappingIndex > 0) canonical += ",";
      canonical += `[${JSONStringify(key)},${JSONStringify(value)}]`;
    }
    canonical += "]]";
  }
  canonical += "]}";
  return computeHash(canonical);
}

function attachHttpCacheRequestIdentityContext<T extends HttpCacheIdentityOptions>(
  options: T,
  context: HttpCacheRequestIdentityContext,
): T {
  ObjectDefineProperty(options, HTTP_CACHE_REQUEST_IDENTITY_CONTEXT, {
    configurable: false,
    enumerable: false,
    value: context,
    writable: false,
  });
  return options;
}

function getHttpCacheRequestIdentityContext(
  options: HttpCacheIdentityOptions,
): HttpCacheRequestIdentityContext | undefined {
  return (options as HttpCacheIdentityOptions & HttpCacheRequestIdentityCarrier)[
    HTTP_CACHE_REQUEST_IDENTITY_CONTEXT
  ];
}

/**
 * Snapshot an import-map fingerprint for one top-level immutable request graph.
 * Callers must create a fresh prepared options object for each top-level request.
 */
export function prepareHttpCacheRequestOptions<T extends CacheOptions>(options: T): T {
  const peers = options.localReact && (runtimeKind === "node" || runtimeKind === "bun")
    ? options.reactPeers ?? captureLocalReactPeers()
    : undefined;
  const prepared = {
    ...options,
    localReact: options.localReact === true && (runtimeKind === "node" || runtimeKind === "bun"),
    ...(options.localReact && (runtimeKind === "node" || runtimeKind === "bun")
      ? {
        reactPeers: peers,
        reactVersion: options.reactVersion ?? peers?.versions.react ??
          resolveInstalledReactRange() ?? DEFAULT_REACT_VERSION,
      }
      : {}),
    serverExternalPackages: canonicalizeServerExternalPackages(options.serverExternalPackages),
  } as T;
  return attachHttpCacheRequestIdentityContext(prepared, {});
}

/** Preserve an existing graph snapshot, or create one for an unprepared entry point. */
export function ensurePreparedHttpCacheRequestOptions<T extends CacheOptions>(options: T): T {
  return getHttpCacheRequestIdentityContext(options)
    ? options
    : prepareHttpCacheRequestOptions(options);
}

/** Clone runtime options while preserving one request graph's identity snapshot. */
export function deriveHttpCacheRequestOptions<T extends CacheOptions>(
  options: T,
  overrides: Pick<CacheOptions, "abortSignal" | "onProgress">,
): T {
  const derived = { ...options, ...overrides } as T;
  const context = getHttpCacheRequestIdentityContext(options) ?? {};
  return attachHttpCacheRequestIdentityContext(derived, context);
}

function getRequestImportMapFingerprint(
  rawUrl: string,
  effectiveOptions: HttpCacheIdentityOptions,
): Promise<string> {
  const context = getHttpCacheRequestIdentityContext(effectiveOptions);
  if (!context) return fingerprintImportMap(effectiveOptions.importMap);

  if (!isCanonicalReactEsmUrl(rawUrl)) {
    context.importMapFingerprint ??= fingerprintImportMap(effectiveOptions.importMap);
    return context.importMapFingerprint;
  }
  context.canonicalReactImportMapFingerprint ??= fingerprintImportMap(
    effectiveOptions.importMap,
  );
  return context.canonicalReactImportMapFingerprint;
}

/** Scope cached SSR code to the runtime and its immutable local peer paths. */
export function captureSSRReactRuntimeIdentity(): {
  reactVersion: string | undefined;
  scope: Promise<string>;
  peers: LocalReactPeerSnapshot;
} {
  const peers = captureLocalReactPeers();
  const imports = peers.paths;
  const versions = peers.versions;
  const scope = fingerprintImportMap({
    imports,
    scopes: { "installed-peer-versions": versions, "installed-peer-roots": peers.roots },
  })
    .then((peers) => `local-react:${runtimeKind}:${peers}`);
  return { reactVersion: versions.react, scope, peers };
}

export function getSSRReactRuntimeCacheScope(peers?: LocalReactPeerSnapshot): Promise<string> {
  if (peers) {
    return fingerprintImportMap({
      imports: peers.paths,
      scopes: { "installed-peer-versions": peers.versions, "installed-peer-roots": peers.roots },
    }).then((identity) => `local-react:${runtimeKind}:${identity}`);
  }
  return captureSSRReactRuntimeIdentity().scope;
}

/** Canonical identity shared by normal caching and all recovery paths. */
export async function buildHttpCacheIdentity(
  url: string,
  options: HttpCacheIdentityOptions,
): Promise<string> {
  const effective = getEffectiveHttpCacheRequest(url, options);
  const normalizedUrl = normalizeHttpUrl(effective.url);
  const importMapFingerprint = await getRequestImportMapFingerprint(url, effective.options);
  const reactVersion = effective.options.reactVersion;
  let localReactScope = "";
  if (effective.options.localReact && (runtimeKind === "node" || runtimeKind === "bun")) {
    getLocalReactPath(
      "react",
      reactVersion ?? effective.options.reactPeers?.versions.react ??
        resolveInstalledReactRange() ?? DEFAULT_REACT_VERSION,
      effective.options.reactPeers,
    );
    // Absolute peer URLs are process-installation references, not portable
    // cache dependencies. Recovery recomputes this scope in the consumer.
    localReactScope = `,${
      JSONStringify(await getSSRReactRuntimeCacheScope(effective.options.reactPeers))
    }`;
  }
  const base = `[${JSONStringify(normalizedUrl)},${
    reactVersion === undefined ? "null" : JSONStringify(reactVersion)
  },${JSONStringify(importMapFingerprint)}${localReactScope}`;
  const serverExternalPackages = canonicalizeServerExternalPackages(
    effective.options.serverExternalPackages,
  );
  if (!serverExternalPackages) return `${HTTP_CACHE_IDENTITY_NAMESPACE}:${base}]`;

  let identity = `${HTTP_CACHE_EXTERNAL_IDENTITY_NAMESPACE}:${base},[`;
  for (let index = 0; index < serverExternalPackages.length; index++) {
    if (index > 0) identity += ",";
    identity += JSONStringify(serverExternalPackages[index]);
  }
  return `${identity}]]`;
}

/** Build recoverable metadata while reusing the request graph's import-map fingerprint. */
export async function buildHttpCacheIdentityMetadata(
  url: string,
  options: HttpCacheIdentityOptions,
): Promise<HttpCacheIdentityMetadata> {
  const effective = getEffectiveHttpCacheRequest(url, options);
  return {
    url: normalizeHttpUrl(effective.url),
    importMap: effective.options.importMap,
    reactVersion: effective.options.reactVersion,
    ...(effective.options.localReact && (runtimeKind === "node" || runtimeKind === "bun")
      ? { localReact: true }
      : {}),
    serverExternalPackages: canonicalizeServerExternalPackages(
      effective.options.serverExternalPackages,
    ),
    importMapFingerprint: await getRequestImportMapFingerprint(url, effective.options),
  };
}

/** Build the versioned, collision-resistant filename and distributed-cache hash. */
export function hashHttpCacheIdentity(identity: string): Promise<string> {
  return computeHash(`${HTTP_CACHE_FILE_HASH_NAMESPACE}\0${identity}`);
}

export function ensureAbsoluteDir(path: string): string {
  return isAbsolute(path) ? path : join(cwd(), path);
}

export function isHttpUrl(specifier: string): boolean {
  return stringStartsWith(specifier, "https://") || stringStartsWith(specifier, "http://");
}

interface CanonicalReactEsmPackage {
  packageName: "react" | "react-dom";
  version: string;
  packageIndex: number;
  url: URL;
  pathSegments: string[];
}

function parseCanonicalReactEsmPackage(rawUrl: string): CanonicalReactEsmPackage | null {
  try {
    const url = new IntrinsicURL(rawUrl);
    if (getURLHostname(url) !== "esm.sh") return null;

    const pathSegments = arrayFilter(
      stringSplit(getURLPathname(url), "/"),
      (segment) => segment.length > 0,
    );
    const prefix = pathSegments[0] ?? "";
    const packageIndex = prefix === "stable" || testRegExp(/^v\d+$/, prefix) ? 1 : 0;
    const match = execRegExp(
      /^(react|react-dom)@(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)$/,
      pathSegments[packageIndex] ?? "",
    );
    if (!match?.[1] || !match[2]) return null;

    return {
      packageName: match[1] as "react" | "react-dom",
      version: match[2],
      packageIndex,
      url,
      pathSegments,
    };
  } catch (_) {
    /* expected: malformed URLs are not canonical React modules */
    return null;
  }
}

/** Return the exact version for an URL in React's canonical esm.sh graph. */
export function getCanonicalReactEsmVersion(rawUrl: string): string | null {
  return parseCanonicalReactEsmPackage(rawUrl)?.version ?? null;
}

/**
 * Align a canonical React URL and its cache options to one project version.
 * The URL version is authoritative when the caller has no resolved version.
 */
export function getEffectiveHttpCacheRequest<T extends HttpCacheIdentityOptions>(
  rawUrl: string,
  options: T,
): EffectiveHttpCacheRequest<T> {
  const parsed = parseCanonicalReactEsmPackage(rawUrl);
  if (!parsed) {
    // Only an authored provider mapping supplies a compatible shared version.
    // Otherwise antd must keep the CSS-in-JS dependency version in its bundle.
    const sharedStyles = options.importMap.imports?.["@ant-design/cssinjs"];
    return { url: sharedStyles ? normalizeHttpUrl(rawUrl, true) : rawUrl, options };
  }

  const version = options.reactVersion ?? parsed.version;
  if (version !== parsed.version) {
    parsed.pathSegments[parsed.packageIndex] = `${parsed.packageName}@${version}`;
    setURLPathname(parsed.url, `/${arrayJoin(parsed.pathSegments, "/")}`);
  }

  const effectiveOptions = {
    ...options,
    importMap: { imports: {}, scopes: {} },
    reactVersion: version,
  } as T;
  const context = getHttpCacheRequestIdentityContext(options);
  if (context) attachHttpCacheRequestIdentityContext(effectiveOptions, context);

  return { url: stringifyURL(parsed.url), options: effectiveOptions };
}

/**
 * Return whether an URL belongs to React's canonical esm.sh module graph.
 *
 * React must remain a process-wide singleton for a given version. Unrelated
 * project import maps therefore must not partition these modules into
 * separate local files.
 */
export function isCanonicalReactEsmUrl(rawUrl: string): boolean {
  return getCanonicalReactEsmVersion(rawUrl) !== null;
}

/**
 * Build a bounded redirect destination for HTTP module diagnostics.
 *
 * Arbitrary paths can contain credentials, so neutral redirects expose only
 * their origin. The known interactive sign-in route is reduced to its
 * canonical first segment before it is retained.
 */
export function sanitizeHttpModuleRedirectDestination(
  rawUrl: string,
): { url: string; isAuthentication: boolean } {
  try {
    const parsed = new IntrinsicURL(rawUrl);
    const origin = getURLOrigin(parsed);
    const pathname = getURLPathname(parsed);
    const isAuthentication = pathname === "/sign-in" || stringStartsWith(pathname, "/sign-in/");
    return {
      url: isAuthentication ? `${origin}/sign-in` : origin,
      isAuthentication,
    };
  } catch (_) {
    return { url: "[invalid-url]", isAuthentication: false };
  }
}

/**
 * Diagnostic for an HTTP module fetch that answered with HTML.
 *
 * A followed redirect takes precedence because the final HTML belongs to the
 * redirect destination, not the authored module URL. Otherwise, only esm.sh
 * gets the "package failed to build" explanation. For any other host, direct
 * the reader to verify that the import resolves to JavaScript. A path starting
 * with "/@/" is the "@/" project alias in absolute form, so it gets a specific
 * alias-resolution instruction.
 */
export function describeHtmlModuleResponse(
  rawUrl: string,
  redirect?: { status: number; url: string; isAuthentication: boolean },
): string {
  let hostname = "";
  let pathname = "";
  try {
    const url = new IntrinsicURL(rawUrl);
    hostname = getURLHostname(url);
    pathname = getURLPathname(url);
  } catch (_) {
    /* expected: URL may be malformed */
  }

  const received = `Received HTML instead of JavaScript from ${rawUrl}.`;
  if (redirect) {
    const instruction = redirect.isAuthentication
      ? "Verify that the module endpoint is accessible without interactive authentication."
      : "Verify that the redirect destination serves a JavaScript module.";
    return `${received} The upstream redirected the module request with HTTP ${redirect.status} ` +
      `to ${redirect.url} before returning HTML. ` +
      instruction;
  }
  if (hostname === "esm.sh") {
    return `${received} The package may not exist or failed to build on esm.sh.`;
  }

  const resolutionInstruction = stringStartsWith(pathname, "/@/")
    ? 'Verify that the "@/" alias import resolves to a project module and does not fall ' +
      "through to the site origin."
    : "Verify that the import resolves to a JavaScript module and does not fall through " +
      "to the site origin.";
  return `${received} ${resolutionInstruction}`;
}

export function isExternalScheme(specifier: string): boolean {
  return stringStartsWith(specifier, "node:") ||
    stringStartsWith(specifier, "data:") ||
    stringStartsWith(specifier, "file:") ||
    stringStartsWith(specifier, "bun:") ||
    stringStartsWith(specifier, "jsr:");
}

export function isRelative(specifier: string): boolean {
  return stringStartsWith(specifier, "./") ||
    stringStartsWith(specifier, "../") ||
    stringStartsWith(specifier, "/");
}

/**
 * Check if a base URL is an HTTP URL being processed (parent module is also from esm.sh).
 * When both parent and child modules are HTTP URLs, relative paths work reliably.
 */
export function isParentHttpModule(baseUrl: string | undefined): boolean {
  return !!baseUrl && isHttpUrl(baseUrl);
}

export function isInternalBare(specifier: string): boolean {
  return stringStartsWith(specifier, "veryfront/") ||
    stringStartsWith(specifier, "#") ||
    stringStartsWith(specifier, "@std/") ||
    stringStartsWith(specifier, "_vf_modules/") ||
    stringStartsWith(specifier, "/_vf_modules/") ||
    stringStartsWith(specifier, "_veryfront/") ||
    stringStartsWith(specifier, "/_veryfront/");
}

/**
 * esm.sh target for modules this cache evaluates server-side. Browser targets
 * get the `browser` export condition, which resolves DOM implementations that
 * throw under SSG.
 *
 * `node`, not `denonext`: this cache keeps SSR runtime-agnostic across Deno,
 * Node, and Bun, and Deno's condition can select Deno-only APIs.
 *
 * Not the `normalizeEsmShUrl` default: that also canonicalizes browser-facing
 * release-asset URLs.
 */
export const SERVER_ESM_TARGET = "node";

const ESM_SH_LEADING_DENONEXT = "/denonext/";

function compactEsmShLibrary(url: URL, searchParams: URLSearchParams, sharedStyles: boolean): void {
  // These entry points otherwise expand into hundreds of individual downloads,
  // exceeding the bounded SSR cache graph. Bundle at the CDN boundary instead
  // of weakening graph limits. Leave resolved artifacts and authored build modes
  // alone; changing them can change side effects or raw-source semantics.
  const packagePath = getURLPathname(url);
  const compactLibrary = testRegExp(
    /^\/(?:(?:stable|v\d+)\/)?(?:antd|react-syntax-highlighter|@ant-design\/icons|lucide-react)(?:@[^/]+)?(?:\/|$)/,
    packagePath,
  );
  if (
    compactLibrary &&
    !testRegExp(/\.(?:m?js|cjs|css|json|map|wasm|svg|png|jpe?g|woff2?|ttf)$/i, packagePath) &&
    !hasURLSearchParam(searchParams, "bundle") &&
    !hasURLSearchParam(searchParams, "standalone") &&
    !hasURLSearchParam(searchParams, "raw") &&
    !hasURLSearchParam(searchParams, "no-bundle") &&
    !hasURLSearchParam(searchParams, "bundle-deps")
  ) {
    setURLSearchParam(searchParams, "bundle", "");
    const existing = getURLSearchParam(searchParams, "external");
    const externals = existing ? stringSplit(existing, ",") : [];
    // CSS-in-JS providers must share the application's cache with Ant Design.
    const peers = sharedStyles && testRegExp(/^\/(?:(?:stable|v\d+)\/)?antd(?:@|\/|$)/, packagePath)
      ? ["react", "react-dom", "@ant-design/cssinjs"]
      : ["react", "react-dom"];
    for (let index = 0; index < peers.length; index++) {
      const peer = peers[index]!;
      if (!arrayIncludesValue(externals, peer)) arrayPush(externals, peer);
    }
    setURLSearchParam(searchParams, "external", arrayJoin(externals, ","));
  }
}

function normalizeEsmShUrlWithSearchParams(
  url: URL,
  searchParams: URLSearchParams,
  sharedStyles = false,
): void {
  if (getURLHostname(url) !== "esm.sh") return;

  // Only a leading `/denonext/` selects a target. An inner one belongs to a
  // resolved build path (`/pkg@1/X-abc/denonext/pkg.mjs`).
  const originalPathname = getURLPathname(url);
  if (stringStartsWith(originalPathname, ESM_SH_LEADING_DENONEXT)) {
    setURLPathname(
      url,
      stringSlice(originalPathname, ESM_SH_LEADING_DENONEXT.length - 1),
    );
  }

  if (!hasURLSearchParam(searchParams, "target")) {
    setURLSearchParam(searchParams, "target", "es2022");
  }

  compactEsmShLibrary(url, searchParams, sharedStyles);

  const canonicalReact = parseCanonicalReactEsmPackage(stringifyURL(url));
  const isBaseReact = canonicalReact?.packageName === "react" &&
    canonicalReact.pathSegments.length === canonicalReact.packageIndex + 1;
  if (isBaseReact) return;

  const existing = getURLSearchParam(searchParams, "external");
  const externals = existing ? stringSplit(existing, ",") : [];
  if (!arrayIncludesValue(externals, "react")) {
    arrayPush(externals, "react");
  }
  // React DOM is also a shared renderer peer. If esm.sh tries to bundle it
  // inside a third-party package (notably react-router 7's DOM entry), it can
  // emit a throwing MODULE_NOT_FOUND stub instead of an import we can link.
  // Never externalize the peer from its own package graph.
  const isReactPeer = testRegExp(
    /^\/(?:stable\/|v\d+\/)?react(?:-dom)?(?:@[^/]+)?(?:\/|$)/,
    getURLPathname(url),
  );
  if (!isReactPeer && !arrayIncludesValue(externals, "react-dom")) {
    arrayPush(externals, "react-dom");
  }
  setURLSearchParam(searchParams, "external", arrayJoin(externals, ","));
}

export function normalizeEsmShUrl(url: URL): void {
  normalizeEsmShUrlWithSearchParams(url, getURLSearchParams(url));
}

export function normalizeHttpUrl(raw: string, sharedStyles = false): string {
  try {
    const url = new IntrinsicURL(raw);
    // Node lazily parses URL.searchParams through mutable Array prototype
    // methods. Decode the raw query first so project code cannot redirect
    // cache identities by replacing those methods.
    const searchParams = parseURLSearchParams(url);
    normalizeEsmShUrlWithSearchParams(url, searchParams, sharedStyles);
    sortURLSearchParams(searchParams);
    writeURLSearchParams(url, searchParams);
    const normalized = stringifyURL(url);

    // esm.sh misbehaves when list-valued params such as
    // `external=react,react-dom` are percent-encoded as `%2C`.
    // Preserve literal commas only for the affected param so unrelated
    // query values remain canonically encoded.
    if (getURLHostname(url) === "esm.sh") {
      const external = getURLSearchParam(searchParams, "external");
      if (!external) return normalized;

      const encodedExternal = EncodeURIComponent(external);
      return stringReplace(
        normalized,
        `external=${encodedExternal}`,
        `external=${decodeEncodedCommas(encodedExternal)}`,
      );
    }

    return normalized;
  } catch (_) {
    /* expected: URL may be malformed */
    return raw;
  }
}

/** Build an opaque identity for correlating one exact HTTP module request. */
export function fingerprintHttpModuleRequest(rawUrl: string): Promise<string> {
  return computeHash(`${HTTP_MODULE_REQUEST_FINGERPRINT_NAMESPACE}\0${normalizeHttpUrl(rawUrl)}`);
}

export function resolveBareSpecifier(
  specifier: string,
  importMap: ImportMapConfig,
  reactVersion: string = DEFAULT_REACT_VERSION,
): string {
  const reactMap = getReactImportMap(reactVersion);
  const reactMapped = reactMap[specifier];
  if (reactMapped) return reactMapped;

  if (stringStartsWith(specifier, "react/")) {
    const subpath = stringSlice(specifier, "react/".length);
    return `https://esm.sh/react@${reactVersion}/${subpath}?external=react&target=es2022`;
  }

  if (stringStartsWith(specifier, "react-dom/")) {
    const subpath = stringSlice(specifier, "react-dom/".length);
    return `https://esm.sh/react-dom@${reactVersion}/${subpath}?external=react&target=es2022`;
  }

  const mapped = resolveImport(specifier, importMap);
  if (mapped !== specifier) return mapped;

  const parsed = parseBarePackageSpecifier(specifier);
  if (parsed == null) {
    return `https://esm.sh/${specifier}?target=${SERVER_ESM_TARGET}`;
  }

  return buildEsmShUrl(
    parsed.packageName,
    parsed.version ?? undefined,
    parsed.subpath ?? undefined,
    { target: SERVER_ESM_TARGET },
  );
}

/**
 * Check if cached HTTP bundle code has file:// paths from a different environment.
 * Returns true if the code should be rejected (has incompatible paths).
 */
export function hasIncompatibleFilePaths(code: string, localCacheDir: string): boolean {
  const filePathPattern = /file:\/\/([^"'\s]+)/gi;
  const expectedCacheRoot = normalize(localCacheDir);
  const expectedCacheChildPrefix = `${expectedCacheRoot}/`;

  let match: RegExpExecArray | null;
  while ((match = execRegExp(filePathPattern, code)) !== null) {
    const path = match[1]!;
    if (!stringIncludes(path, "veryfront-http-bundle")) continue;

    if (path !== expectedCacheRoot && !stringStartsWith(path, expectedCacheChildPrefix)) {
      logger.debug("Bundle has incompatible file path from different environment", {
        path,
        expectedDir: expectedCacheRoot,
      });
      return true;
    }
  }

  return false;
}
