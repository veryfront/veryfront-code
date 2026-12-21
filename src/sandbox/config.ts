import { CONFIG_INVALID } from "#veryfront/errors";
import { getVeryfrontCloudAuthToken } from "#veryfront/platform/cloud/resolver.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { getHostSecret, hasEnvFileValueSource } from "#veryfront/platform/compat/process/env.ts";
import {
  requireHostPrivateApiHttps,
  resolveHostOwnedApiBaseUrl,
} from "#veryfront/config/host-api-base.ts";
import { getRuntimeRequestContext } from "#veryfront/platform/runtime-request-context.ts";
import { getCurrentVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import {
  createHostInternalOriginBoundOutboundFetch,
  createVeryfrontApiOriginBoundOutboundFetch,
  guardedExactHttpLoopbackOutboundFetch,
} from "#veryfront/security/http/outbound-fetch.ts";
import { readUnverifiedTokenUse } from "#veryfront/security/unverified-token-claims.ts";
import type { SandboxClientOptions } from "./types.ts";

const NativeURL = URL;
const applyIntrinsic = Reflect.apply;
const stringTrim = String.prototype.trim;
const stringReplace = String.prototype.replace;
const urlOriginGetter = Object.getOwnPropertyDescriptor(NativeURL.prototype, "origin")?.get;

/** The token use of the credential a sandbox command holds as `VERYFRONT_API_TOKEN`. */
const SANDBOX_EXECUTION_TOKEN_USE = "sandbox_execution";

function trimString(value: string | undefined): string | undefined {
  return value === undefined ? undefined : applyIntrinsic(stringTrim, value, []) as string;
}

function isHostApiOrigin(value: string): boolean {
  return sameApiOrigin(value, resolveHostOwnedApiBaseUrl());
}

function sameApiOrigin(left: string, right: string): boolean {
  if (!urlOriginGetter) return false;
  try {
    return applyIntrinsic(urlOriginGetter, new NativeURL(left), []) ===
      applyIntrinsic(urlOriginGetter, new NativeURL(right), []);
  } catch {
    return false;
  }
}

/** @internal Send sandbox traffic through the host transport and reject cross-origin redirects. */
export function fetchSandboxUrl(url: string, init?: RequestInit): Promise<Response> {
  const origin = urlOriginGetter
    ? applyIntrinsic(urlOriginGetter, new NativeURL(url), []) as string
    : "";
  if (/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin)) {
    return guardedExactHttpLoopbackOutboundFetch(url, { ...init, redirect: "error" });
  }
  return createVeryfrontApiOriginBoundOutboundFetch(url)(url, init);
}

/** @internal Fetch a host-selected sandbox runtime route, including private Kubernetes DNS. */
export function fetchSandboxRuntimeUrl(url: string, init?: RequestInit): Promise<Response> {
  return createHostInternalOriginBoundOutboundFetch(url)(url, init);
}

function sandboxApiUrlEnvironmentKey(): "VERYFRONT_API_URL" | "VERYFRONT_API_BASE_URL" {
  return getHostEnv("VERYFRONT_API_URL") ? "VERYFRONT_API_URL" : "VERYFRONT_API_BASE_URL";
}

export function resolveSandboxApiUrl(options: SandboxClientOptions = {}): string {
  const url = options.apiUrl || getCurrentVeryfrontCloudContext()?.apiBaseUrl ||
    getHostEnv(sandboxApiUrlEnvironmentKey());
  if (url) return applyIntrinsic(stringReplace, url, [/(?<!\/)\/+$/, ""]) as string;

  // Fail closed: never silently default to the production API while attaching an
  // ambient auth token — missing API URL configuration in staging/CI would
  // otherwise send credentialed traffic to prod. Require an explicit value.
  throw CONFIG_INVALID.create({
    detail:
      "Sandbox API URL not configured. Set VERYFRONT_API_URL or VERYFRONT_API_BASE_URL, or pass apiUrl explicitly.",
  });
}

function resolveScopedSandboxAuthToken(
  selectedApiUrl: string,
  scopedToken: string | undefined,
  scopedApiUrl: string | undefined,
): string | undefined {
  if (scopedApiUrl && sameApiOrigin(selectedApiUrl, scopedApiUrl)) {
    if (scopedToken) return scopedToken;
    throw CONFIG_INVALID.create({
      detail: "Sandbox auth must be supplied with the scoped Veryfront API URL.",
    });
  }
  if (scopedToken) {
    if (!scopedApiUrl && isHostApiOrigin(selectedApiUrl)) return scopedToken;
    throw CONFIG_INVALID.create({
      detail: "Sandbox auth must match the scoped Veryfront API URL.",
    });
  }

  return undefined;
}

function resolveEnvironmentSandboxAuthToken(
  options: SandboxClientOptions,
  selectedApiUrl: string,
): string | undefined {
  if (options.apiUrl === undefined) {
    const environmentToken = trimString(getHostEnv("VERYFRONT_API_TOKEN"));
    if (environmentToken) {
      if (getHostSecret("VERYFRONT_API_TOKEN") === environmentToken) {
        if (isHostApiOrigin(selectedApiUrl)) {
          requireHostPrivateApiHttps(selectedApiUrl);
          return environmentToken;
        }
        throw CONFIG_INVALID.create({
          detail: "Sandbox auth must be provided explicitly for a custom API URL.",
        });
      }
      const tokenFromEnvFile = hasEnvFileValueSource("VERYFRONT_API_TOKEN");
      const urlFromEnvFile = hasEnvFileValueSource(sandboxApiUrlEnvironmentKey());
      if (tokenFromEnvFile === urlFromEnvFile) return environmentToken;
      throw CONFIG_INVALID.create({
        detail: "Sandbox API URL and auth token must come from matching environment sources.",
      });
    }
  }

  return undefined;
}

/**
 * Resolves the credential the sandbox client sends. A sandbox command's own
 * credential is refused: it is minted for one command's API calls and never
 * creates or controls sandboxes.
 */
export function resolveSandboxAuthToken(options: SandboxClientOptions = {}): string {
  const token = resolveSandboxAuthTokenCandidate(options);
  if (readUnverifiedTokenUse(token) === SANDBOX_EXECUTION_TOKEN_USE) {
    throw CONFIG_INVALID.create({
      detail: "A sandbox command credential cannot create or control sandboxes.",
    });
  }
  return token;
}

function resolveSandboxAuthTokenCandidate(options: SandboxClientOptions): string {
  const explicitToken = trimString(options.authToken);
  if (explicitToken) return explicitToken;

  // Caller-selected origins form a separate credential domain. Ambient
  // host login credentials can be reused only for the host API. A credential
  // already bound to the current request remains caller-owned unless it is
  // the host-private login credential.
  const selectedApiUrl = resolveSandboxApiUrl(options);
  const scopedContext = getCurrentVeryfrontCloudContext();
  const scopedToken = trimString(scopedContext?.apiToken);
  const scopedApiUrl = trimString(scopedContext?.apiBaseUrl);
  const scopedAuthToken = resolveScopedSandboxAuthToken(selectedApiUrl, scopedToken, scopedApiUrl);
  if (scopedAuthToken !== undefined) return scopedAuthToken;

  const requestToken = trimString(getRuntimeRequestContext()?.token);
  if (requestToken) {
    if (requestToken === getHostSecret("VERYFRONT_API_TOKEN")) {
      if (!isHostApiOrigin(selectedApiUrl)) {
        throw CONFIG_INVALID.create({
          detail: "Sandbox auth must be provided explicitly for a custom API URL.",
        });
      }
      requireHostPrivateApiHttps(selectedApiUrl);
    }
    return requestToken;
  }

  const environmentToken = resolveEnvironmentSandboxAuthToken(options, selectedApiUrl);
  if (environmentToken !== undefined) return environmentToken;

  if (!isHostApiOrigin(selectedApiUrl)) {
    throw CONFIG_INVALID.create({
      detail: "Sandbox auth must be provided explicitly for a custom API URL.",
    });
  }

  const authToken = getVeryfrontCloudAuthToken();
  if (authToken && authToken === getHostSecret("VERYFRONT_API_TOKEN")) {
    requireHostPrivateApiHttps(selectedApiUrl);
  }
  if (authToken) return authToken;

  throw CONFIG_INVALID.create({
    detail:
      "Sandbox auth not configured. Set VERYFRONT_API_KEY, provide request-scoped Veryfront credentials, or pass authToken explicitly.",
  });
}
