import {
  getHostApiOriginExcludingEnvFile,
  getHostBootEnv,
  getHostEnvExcludingEnvFile,
} from "#veryfront/platform/compat/process/env.ts";

const NativeURL = URL;
const urlOrigin = Object.getOwnPropertyDescriptor(NativeURL.prototype, "origin")!.get!;
const urlProtocol = Object.getOwnPropertyDescriptor(NativeURL.prototype, "protocol")!.get!;
const urlUsername = Object.getOwnPropertyDescriptor(NativeURL.prototype, "username")!.get!;
const urlPassword = Object.getOwnPropertyDescriptor(NativeURL.prototype, "password")!.get!;
const urlSearch = Object.getOwnPropertyDescriptor(NativeURL.prototype, "search")!.get!;
const urlHash = Object.getOwnPropertyDescriptor(NativeURL.prototype, "hash")!.get!;
const DEFAULT_HOST_API_BASE_URL = "https://api.veryfront.com";
const HOST_API_ENV_KEYS = ["VERYFRONT_API_URL", "VERYFRONT_API_BASE_URL"] as const;
const applyIntrinsic = Reflect.apply;
const stringCharCodeAt = String.prototype.charCodeAt;
const stringEndsWith = String.prototype.endsWith;
const stringSlice = String.prototype.slice;
const stringTrim = String.prototype.trim;
const stringToLowerCase = String.prototype.toLowerCase;

function normalizeHostApiEnv(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = applyIntrinsic(stringTrim, value, []) as string;
  return trimmed || undefined;
}

/** @internal Exact HTTP API origin authorized by the operator at process boot. */
export function isHostHttpApiOrigin(value: string): boolean {
  let target: URL;
  try {
    target = new NativeURL(value);
    if (
      applyIntrinsic(urlProtocol, target, []) !== "http:" ||
      applyIntrinsic(urlUsername, target, []) || applyIntrinsic(urlPassword, target, [])
    ) {
      return false;
    }
  } catch {
    return false;
  }
  for (let index = 0; index < HOST_API_ENV_KEYS.length; index++) { // NOSONAR: bypass project-replaced iterator hooks.
    const configuredApi = normalizeHostApiEnv(getHostBootEnv(HOST_API_ENV_KEYS[index]!));
    if (!configuredApi) continue;
    try {
      const configured = new NativeURL(configuredApi);
      if (
        applyIntrinsic(urlProtocol, configured, []) === "http:" &&
        applyIntrinsic(urlSearch, configured, []) === "" &&
        applyIntrinsic(urlHash, configured, []) === "" &&
        applyIntrinsic(urlUsername, configured, []) === "" &&
        applyIntrinsic(urlPassword, configured, []) === "" &&
        applyIntrinsic(urlOrigin, target, []) === applyIntrinsic(urlOrigin, configured, [])
      ) return true;
    } catch {
      // An invalid host URL cannot authorize this origin.
    }
  }
  return false;
}

/** Exact host-owned internal origin captured before project code runs, for source reads only. */
export function isHostInternalSourceApiOrigin(value: string): boolean {
  const configured = getHostApiOriginExcludingEnvFile("VERYFRONT_API_INTERNAL_URL");
  if (!configured) return false;
  try {
    const host = new NativeURL(configured);
    const target = new NativeURL(value);
    const protocol = applyIntrinsic(urlProtocol, host, []);
    return (protocol === "http:" || protocol === "https:") &&
      applyIntrinsic(urlUsername, host, []) === "" &&
      applyIntrinsic(urlPassword, host, []) === "" &&
      applyIntrinsic(urlSearch, host, []) === "" &&
      applyIntrinsic(urlHash, host, []) === "" &&
      applyIntrinsic(urlUsername, target, []) === "" &&
      applyIntrinsic(urlPassword, target, []) === "" &&
      applyIntrinsic(urlOrigin, target, []) === applyIntrinsic(urlOrigin, host, []);
  } catch {
    return false;
  }
}

/** Require HTTPS or an explicitly authorized HTTP API before attaching host credentials. */
export function requireHostPrivateApiHttps(value: string): string {
  const prefix = applyIntrinsic(stringSlice, value, [0, 8]) as string;
  if (applyIntrinsic(stringToLowerCase, prefix, []) !== "https://" && !isHostHttpApiOrigin(value)) {
    throw new TypeError("Host-private credentials require an HTTPS API endpoint");
  }
  return value;
}

function normalizeHostApiUrl(value: string): string {
  let end = value.length;
  while (end > 0 && applyIntrinsic(stringCharCodeAt, value, [end - 1]) === 47) end--;
  const normalized = applyIntrinsic(stringSlice, value, [0, end]) as string;
  if (applyIntrinsic(stringEndsWith, normalized, ["/graphql"]) as boolean) {
    return `${applyIntrinsic(stringSlice, normalized, [0, -"/graphql".length]) as string}/api`;
  }
  return normalized;
}

function getHostApiEnv(key: "VERYFRONT_API_BASE_URL" | "VERYFRONT_API_URL"): string | undefined {
  // loadEnv copies repository values into the process environment. Preserve
  // the source record as the trust boundary instead of treating that later
  // process mutation as a host export.
  return getHostEnvExcludingEnvFile(key);
}

/**
 * Resolve the API origin paired with a host-private stored login token.
 *
 * `VERYFRONT_API_URL` comes first, matching `resolveCliApiUrl()` in
 * `cli/shared/constants.ts`: a host that exports both must not see its
 * requests move to the other server just because the credential came from the
 * token store. Only host-owned sources are read, so a project `.env` cannot
 * steer a request that carries the credential.
 */
export function resolveHostOwnedApiBaseUrl(): string {
  const hostApiUrl = normalizeHostApiEnv(getHostApiEnv("VERYFRONT_API_URL"));
  if (hostApiUrl) {
    return normalizeHostApiUrl(hostApiUrl);
  }
  const hostApiBaseUrl = normalizeHostApiEnv(getHostApiEnv("VERYFRONT_API_BASE_URL"));
  return hostApiBaseUrl ? normalizeHostApiUrl(hostApiBaseUrl) : DEFAULT_HOST_API_BASE_URL;
}

/**
 * Match the runtime source client: BASE selects its public API even when URL
 * selects a separate internal endpoint. Stored-login URL precedence is separate.
 */
export function resolveHostOwnedSourceApiBaseUrl(): string {
  const hostApiBaseUrl = normalizeHostApiEnv(getHostApiEnv("VERYFRONT_API_BASE_URL"));
  if (hostApiBaseUrl) return normalizeHostApiUrl(hostApiBaseUrl);
  const hostApiUrl = normalizeHostApiEnv(getHostApiEnv("VERYFRONT_API_URL"));
  return hostApiUrl ? normalizeHostApiUrl(hostApiUrl) : DEFAULT_HOST_API_BASE_URL;
}
