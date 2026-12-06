/**
 * Centralized CLI constants
 * @module cli/shared/constants
 */

import { type EnvironmentConfig, getEnvironmentConfig } from "veryfront/config";

export const DEFAULT_DEV_PORT = 3000;
export const DEFAULT_PROXY_PORT = 8080;
export const DEFAULT_MCP_PORT = 9999;
export const DEV_MCP_PORT_OFFSET = 2;
export const DEFAULT_DEV_MCP_PORT = DEFAULT_DEV_PORT + DEV_MCP_PORT_OFFSET;
export const DEFAULT_CALLBACK_PORT = 9876;
export const MAX_PORT_ATTEMPTS = 100;

export const DEFAULT_API_URL = "https://api.veryfront.com";
export const DEFAULT_LOCAL_API_URL = "https://api.veryfront.com";

/**
 * Select the matching hosted web environment for an operator-selected API.
 *
 * Any host under veryfront.org (api.veryfront.org, api.staging.veryfront.org,
 * a fully qualified "api.veryfront.org.") is staging, so its Studio and
 * Preview links must stay on veryfront.org instead of falling back to production.
 */
export function getCloudDomain(apiUrl: string = DEFAULT_API_URL): string {
  try {
    const hostname = new URL(apiUrl).hostname.replace(/\.$/, "");
    const isStaging = hostname === "veryfront.org" || hostname.endsWith(".veryfront.org");
    return isStaging ? "veryfront.org" : "veryfront.com";
  } catch {
    return "veryfront.com";
  }
}

export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

/** Normalize an API endpoint for REST requests without rewriting custom REST prefixes. */
export function resolveRestApiBaseUrl(
  value: string,
  addDefaultRestPath: boolean,
): string {
  const normalized = trimTrailingSlashes(value.trim());
  if (normalized.endsWith("/graphql")) return `${normalized.slice(0, -8)}/api`;
  if (normalized.endsWith("/api") || !addDefaultRestPath) return normalized;
  return `${normalized}/api`;
}

function getExplicitApiBaseUrl(env: EnvironmentConfig): string | undefined {
  if (!env.apiBaseUrl || env.apiBaseUrl === DEFAULT_API_URL) return undefined;
  return env.apiBaseUrl;
}

/** Environment variables that can steer the CLI at a different API host. */
export type ApiUrlEnvKey = "VERYFRONT_API_URL" | "VERYFRONT_API_BASE_URL";

/**
 * Every environment key that can move the CLI to another API host.
 *
 * Trust decisions must neutralise all of them together: `apiBaseUrl` derives
 * from `apiUrl` when unset, so removing one still leaves the other pointing at
 * a repository-supplied host.
 */
export const API_URL_ENV_KEYS: readonly ApiUrlEnvKey[] = [
  "VERYFRONT_API_URL",
  "VERYFRONT_API_BASE_URL",
];

/** Which input supplied the effective API URL. */
export type ApiUrlOrigin =
  | { source: "env"; key: ApiUrlEnvKey }
  | { source: "config-file" }
  | { source: "default" };

/**
 * Resolve the API URL together with the input that supplied it.
 *
 * Callers that decide whether a credential may travel to the resolved host
 * need the origin, not just the string: a URL that came from a checked-in
 * `veryfront.json` (or from a project `.env` file) is controlled by whoever
 * wrote the repository, while one that came from the real process environment
 * is an operator decision.
 */
export function resolveCliApiUrlWithOrigin(
  env: EnvironmentConfig = getEnvironmentConfig(),
  configApiUrl?: string,
): { apiUrl: string; origin: ApiUrlOrigin } {
  // VERYFRONT_API_URL wins. A non-default VERYFRONT_API_BASE_URL is an
  // operator override, so it wins over a checked-in veryfront.json apiUrl.
  // The default production apiBaseUrl stays below project config.
  if (env.apiUrl != null) {
    return { apiUrl: env.apiUrl, origin: { source: "env", key: "VERYFRONT_API_URL" } };
  }

  const explicitApiBaseUrl = getExplicitApiBaseUrl(env);
  if (explicitApiBaseUrl != null) {
    return {
      apiUrl: explicitApiBaseUrl,
      origin: { source: "env", key: "VERYFRONT_API_BASE_URL" },
    };
  }

  if (configApiUrl != null) {
    return { apiUrl: configApiUrl, origin: { source: "config-file" } };
  }

  return { apiUrl: env.apiBaseUrl ?? DEFAULT_API_URL, origin: { source: "default" } };
}

export function resolveCliApiUrl(
  env: EnvironmentConfig = getEnvironmentConfig(),
  configApiUrl?: string,
): string {
  return resolveCliApiUrlWithOrigin(env, configApiUrl).apiUrl;
}

// Captured at module load, before any project config executes: trust
// comparisons below run after `veryfront.config.ts` may have replaced the
// global `URL` constructor, its accessors, or `String.prototype.slice`.
const NativeURL = URL;
const applyIntrinsic = Reflect.apply;
const stringSlice = String.prototype.slice;
const urlProtocolGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "protocol")?.get;
const urlHostGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "host")?.get;
const urlUsernameGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "username")?.get;
const urlPasswordGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "password")?.get;
const urlPathnameGet = Object.getOwnPropertyDescriptor(NativeURL.prototype, "pathname")?.get;

function readUrlPart(url: URL, getter: ((this: URL) => string) | undefined): string {
  if (!getter) throw new TypeError("URL accessors are unavailable");
  return applyIntrinsic(getter, url, []) as string;
}

/**
 * Compare two API URLs by their parsed components rather than their spelling.
 *
 * `https://API.VERYFRONT.COM`, `https://api.veryfront.com:443` and
 * `https://api.veryfront.com/` all address the same host, so none of them is a
 * redirect away from the endpoint the CLI would have used anyway. Parsing uses
 * URL intrinsics captured before project code runs, so a replaced global `URL`
 * cannot make two hosts compare equal.
 */
export function isSameApiEndpoint(a: string, b: string): boolean {
  if (a === b) return true;

  try {
    const left = new NativeURL(a);
    const right = new NativeURL(b);
    return readUrlPart(left, urlProtocolGet) === readUrlPart(right, urlProtocolGet) &&
      readUrlPart(left, urlHostGet) === readUrlPart(right, urlHostGet) &&
      readUrlPart(left, urlUsernameGet) === readUrlPart(right, urlUsernameGet) &&
      readUrlPart(left, urlPasswordGet) === readUrlPart(right, urlPasswordGet) &&
      stripTrailingSlashes(readUrlPart(left, urlPathnameGet)) ===
        stripTrailingSlashes(readUrlPart(right, urlPathnameGet));
  } catch {
    // An unparseable URL can only be treated as equal to itself.
    return false;
  }
}

function stripTrailingSlashes(pathname: string): string {
  let end = pathname.length;
  while (end > 0 && pathname[end - 1] === "/") end--;
  return applyIntrinsic(stringSlice, pathname, [0, end]) as string;
}

export function getApiUrl(env: EnvironmentConfig = getEnvironmentConfig()): string {
  return resolveCliApiUrl(env);
}

export const DEFAULT_LOGIN_TIMEOUT_MS = 120_000;
export const SHUTDOWN_TIMEOUT_MS = 3_000;
export const REQUEST_TIMEOUT_MS = 3_000;

/**
 * Dashboard page where users mint a Veryfront API token.
 * `/settings/api-keys` is a legacy path that 301-redirects here.
 */
export const API_KEYS_URL = "veryfront.com/account/api-keys";

export const CONFIG_DIR_NAME = "veryfront";
export const TOKEN_FILE_NAME = "token";
export const TOKEN_FILE_PERMISSIONS = 0o600;
