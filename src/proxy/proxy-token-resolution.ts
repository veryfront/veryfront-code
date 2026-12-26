import type { TokenRequestOptions, TokenScope } from "./token-manager.ts";
import { createAbortError } from "#veryfront/utils/abort.ts";
import { isBrowserNavigation } from "./error-response.ts";
import { OAuthTokenRequestError } from "./oauth-client.ts";
import {
  INGRESS_API_TOKEN_HEADER,
  readIngressCredential,
} from "#veryfront/security/http/ingress-credentials.ts";
import {
  ENVIRONMENT_ACCESS_TOKEN_USE,
  type VerifiedProjectSession,
  verifyProjectSession,
} from "./proxy-access-control.ts";
import {
  HOST_SESSION,
  isPlatformCookie,
  LEGACY_SESSION,
  projectHost,
  readPlatformCookie,
} from "#veryfront/security/http/project-cookies.ts";

export interface ProxyTokenResolutionConfig {
  apiBaseUrl?: string;
  projectSessions?: boolean;
  apiClientId: string;
  apiClientSecret: string;
  apiToken?: string;
}

export interface ProxyTokenManager {
  getToken(
    scope: TokenScope,
    projectSlug?: string,
    customDomain?: string,
    options?: TokenRequestOptions,
  ): Promise<string>;
}

export interface ProxyTokenResolutionLogger {
  debug: (msg: string, extra?: Record<string, unknown>) => void;
  info: (msg: string, extra?: Record<string, unknown>) => void;
  warn: (msg: string, extra?: Record<string, unknown>) => void;
  error: (msg: string, error?: unknown, extra?: Record<string, unknown>) => void;
}

export interface ResolveProxyRequestTokenOptions {
  req: Request;
  url: URL;
  scope: TokenScope;
  host: string;
  projectSlug: string | undefined;
  config: ProxyTokenResolutionConfig;
  tokenManager: ProxyTokenManager;
  logger?: ProxyTokenResolutionLogger;
  allowSignedInternalControlPlaneToken?: boolean;
  signedInternalControlPlaneRequest?: boolean;
  tokenStrategy?: "preview-user-first" | "service-first";
  tokenFetchErrorMessage: string;
}

export interface ResolvedProxyRequestToken {
  token?: string;
  tokenSource?: "signed-internal" | "user" | "service" | "static";
  userToken?: string;
  projectSession?: VerifiedProjectSession;
  tokenFetchError?: unknown;
}

export function extractUserToken(cookieHeader: string): string | undefined {
  const host = readPlatformCookie(cookieHeader, HOST_SESSION);
  return (host === undefined ? readPlatformCookie(cookieHeader, LEGACY_SESSION) : host) ??
    undefined;
}

export async function sessionDigest(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll(
    "/",
    "_",
  ).replaceAll("=", "");
}

function legacyValues(header: string) {
  const values: string[] = [];
  for (const part of header.split(";")) {
    const token = readPlatformCookie(part, LEGACY_SESSION);
    if (token) values.push(token);
  }
  return values;
}

// This suffix can only invalidate a proof on a session change. It never
// authenticates a legacy credential. Only the API-signed digest can do that.
export function sessionChangeMarker(header: string) {
  return sessionDigest(JSON.stringify(legacyValues(header)));
}

export function legacySessionDigests(header: string) {
  return Promise.all(legacyValues(header).map(sessionDigest));
}

export async function matchingSession(header: string, digest: string) {
  for (const token of legacyValues(header)) {
    if (await sessionDigest(token) === digest) return token;
  }
}

// A previous session can still match on a narrower path after an account
// switch. Require a new exchange if any additional value was not observed
// on the page or callback. Only the signed digest chooses the preview token.
async function hasNewSession(header: string, markers: string[], signedDigest: string) {
  if (!markers.length) return false;
  const digests = await legacySessionDigests(header);
  return digests.some((digest) =>
    digest !== signedDigest && !markers.includes("=" + digest) && !markers.includes("+" + digest)
  );
}

function isAssetRead(req: Request, path: string) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  return /\.(?:m?js|css|woff2?|ttf|svg|png|jpe?g|gif|webp|avif|ico)$/i.test(path);
}

async function unchangedSession(
  req: Request,
  path: string,
  cookies: string,
  markers: string[],
  current: string,
) {
  if (path === "/_vf/project-session") return markers[0] === current;
  if (markers.includes(current)) return true;
  // Assets can see only a subset of the cookies. A new navigation must
  // match an observed set or establish its own session. An empty subset
  // cannot distinguish a path-scoped cookie from a removed root cookie.
  if (isBrowserNavigation(req) || !markers.some((m) => m.startsWith("+"))) return false;
  if (!isAssetRead(req, path) && markers.includes(await pairedPathMarker("/_vf"))) return false;
  return (await legacySessionDigests(cookies)).every((digest) => markers.includes("+" + digest));
}

// A cookie sent on the original path would also be sent on its descendants.
// Remember that scope without putting a visitor's path in a cookie.
export async function pairedPathMarker(path: string) {
  return "!" + path.length + ":" + await sessionDigest(path);
}

async function lostPathSession(path: string, markers: string[]) {
  for (const marker of markers) {
    if (!marker.startsWith("!")) continue;
    const length = Number(marker.slice(1, marker.indexOf(":")));
    const prefix = path.slice(0, length);
    if (
      (prefix === path || prefix.endsWith("/") || path[length] === "/") &&
      await pairedPathMarker(prefix) === marker
    ) return true;
  }
  return false;
}

/** Keep platform credentials and pending exchange state out of project requests. */
export function stripUserTokenCookie(
  cookieHeader: string,
  hostedProject = true,
): string | undefined {
  const kept: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const separatorIndex = trimmed.indexOf("=");
    const name = separatorIndex === -1 ? trimmed : trimmed.slice(0, separatorIndex).trim();
    if (hostedProject ? isPlatformCookie(name) : name === LEGACY_SESSION) continue;
    kept.push(trimmed);
  }
  if (kept.length === 0) return undefined;
  return kept.join("; ");
}

/**
 * Token service deployments report an unknown project identity with either
 * HTTP 400 (legacy) or HTTP 404. Classify that contract at the typed HTTP
 * boundary without coupling the proxy to response prose.
 */
export function isMissingProxyProjectError(error: unknown): boolean {
  try {
    return error instanceof OAuthTokenRequestError &&
      (error.status === 400 || error.status === 404);
  } catch {
    return false;
  }
}

/**
 * Whether a cookie token says it is an environment access token.
 *
 * The API mints these for the access gate and refuses them as a session, so a
 * preview that forwards one as its project credential fails to read the
 * project after the gate has let the request through. The claim is read
 * without verifying the signature: it only selects the service token for the
 * project read, never lets a request past the gate, which verifies the token
 * and checks its binding and owner on its own.
 */
function claimsEnvironmentAccess(token: string): boolean {
  const segments = token.split(".");
  if (segments.length !== 3) return false;
  try {
    const base64 = segments[1]!.replaceAll("-", "+").replaceAll("_", "/");
    const payload: unknown = JSON.parse(
      atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")),
    );
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(payload, "tokenUse");
    return descriptor !== undefined && "value" in descriptor &&
      descriptor.value === ENVIRONMENT_ACCESS_TOKEN_USE;
  } catch {
    return false;
  }
}

export async function resolveProxyRequestToken(
  options: ResolveProxyRequestTokenOptions,
): Promise<ResolvedProxyRequestToken> {
  const {
    config,
    host,
    logger,
    projectSlug,
    req,
    scope,
    tokenFetchErrorMessage,
    tokenManager,
    url,
  } = options;
  const cookies = req.headers.get("cookie") ?? "";
  // A custom domain owns its __Host- cookies. Only its legacy platform
  // credential participates in the existing protected-environment gate.
  const hosted = projectHost(host);
  let userToken = hosted
    ? extractUserToken(cookies)
    : readPlatformCookie(cookies, LEGACY_SESSION) ?? undefined;
  let projectSession: VerifiedProjectSession | undefined;
  const hostCookie = readPlatformCookie(cookies, HOST_SESSION);
  const mode = req.headers.get("sec-fetch-mode");
  if (
    hosted && (config.projectSessions || hostCookie !== undefined)
  ) {
    const [proof, ...markers] = hostCookie?.split("~") ?? [];
    projectSession = proof && config.apiBaseUrl
      ? await verifyProjectSession(proof, config.apiBaseUrl, host)
      : undefined;
    // A non-browser probe explicitly confirms its session. Environment tokens
    // are gate-only and independently checked against the project and environment.
    // Node fetch supplies cors even on server-side requests. Browser scripts
    // cannot set the Sec- confirmation, and navigations never qualify.
    const probe = hostCookie === undefined && userToken &&
      !req.headers.has("sec-fetch-site") && !req.headers.has("sec-fetch-dest") &&
      (mode === null || mode === "cors") &&
      (claimsEnvironmentAccess(userToken) ||
        req.headers.get("sec-veryfront-probe") === await sessionDigest(userToken));
    if (!probe) {
      const paired = projectSession && await matchingSession(cookies, projectSession.sessionDigest);
      if (
        projectSession && paired &&
        await hasNewSession(cookies, markers, projectSession.sessionDigest)
      ) {
        projectSession = undefined;
      } else if (projectSession && !paired) {
        const current = await sessionChangeMarker(cookies);
        // Only the first marker was observed at the callback. A page-scoped
        // marker must not mask sign-out on the path that held the session.
        const unchanged = await unchangedSession(req, url.pathname, cookies, markers, current);
        if (
          projectSession.independentUntil <= Date.now() / 1000 ||
          (markers.length > 0 && !unchanged) || await lostPathSession(url.pathname, markers)
        ) {
          projectSession = undefined;
        }
      }
      userToken = scope === "preview" && projectSession ? paired : undefined;
    }
  }
  const useSignedInternalControlPlaneToken = options.allowSignedInternalControlPlaneToken &&
    options.signedInternalControlPlaneRequest;
  const tokenStrategy = options.tokenStrategy ?? "preview-user-first";
  const useUserTokenForPreview = tokenStrategy === "preview-user-first";

  let token: string | undefined;
  let tokenSource: ResolvedProxyRequestToken["tokenSource"];
  let tokenFetchError: unknown;

  if (useSignedInternalControlPlaneToken) {
    // In combined mode the runtime took this off the request before
    // interception; a standalone proxy reads it from the headers.
    token = readIngressCredential(req, INGRESS_API_TOKEN_HEADER) ?? undefined;
    if (token) tokenSource = "signed-internal";
    logger?.debug("Using signed control-plane token for internal request", {
      pathname: url.pathname,
      scope,
    });
  } else if (
    scope === "preview" && userToken && useUserTokenForPreview &&
    !claimsEnvironmentAccess(userToken)
  ) {
    token = userToken;
    tokenSource = "user";
    logger?.debug("Using user auth token for preview");
  }

  if (!token && config.apiClientId && config.apiClientSecret) {
    const customDomain = projectSlug ? undefined : host;
    if (projectSlug || customDomain) {
      try {
        token = await tokenManager.getToken(
          scope,
          projectSlug,
          customDomain,
          { signal: req.signal },
        );
        tokenSource = "service";
      } catch (error) {
        if (req.signal.aborted) throw createAbortError(req.signal.reason);
        tokenFetchError = error;
        if (!isMissingProxyProjectError(error)) {
          logger?.error(tokenFetchErrorMessage, error, {
            projectSlug,
            customDomain,
          });
        }
      }
    }
  }

  if (!token && config.apiToken) {
    token = config.apiToken;
    tokenSource = "static";
    logger?.debug("Using static API token fallback");
  }

  return {
    token,
    tokenSource,
    userToken,
    tokenFetchError,
    ...(projectSession && { projectSession }),
  };
}
