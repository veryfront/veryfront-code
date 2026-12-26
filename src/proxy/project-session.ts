import { encodeBase64 } from "#veryfront/utils";
import { normalizeApiBaseUrl } from "./server-resolver.ts";
import {
  HOST_SESSION,
  isPlatformCookie,
  LEGACY_SESSION,
  projectHost,
  readPlatformCookie,
  SESSION_FLOW,
} from "#veryfront/security/http/project-cookies.ts";
import type { ProxyContext } from "./handler.ts";
import { createProxyErrorResponse, isBrowserNavigation } from "./error-response.ts";
import { buildProxyAuthRedirectUrl, verifyProjectSession } from "./proxy-access-control.ts";
import {
  legacySessionDigests,
  matchingSession,
  pairedPathMarker,
  sessionChangeMarker,
  sessionDigest,
} from "./proxy-token-resolution.ts";
import { normalizeProxyOriginFormPath } from "./request-path.ts";
import { readProxyResponseJson } from "./response-body.ts";

const callback = "/_vf/project-session";
const attributes = "Path=/; Secure; HttpOnly; SameSite=None";
const valuePattern = /^[A-Za-z0-9_-]{43}$/;
type ExchangeInput = { host: string; project_id: string; code: string; code_verifier: string };
type Exchange = (
  input: ExchangeInput,
  signal?: AbortSignal,
) => Promise<{ token: string; expires_in: number; sessionDigest: string } | null>;

export function createProjectExchange(
  base: string,
  user: string,
  password: string,
  apiBaseUrl: string,
): Exchange {
  if (!user || !password) {
    throw new Error(
      "Project sessions require VERYFRONT_API_INTERNAL_USER and VERYFRONT_API_INTERNAL_PASS",
    );
  }
  const endpoint = new URL("internal/project-session", normalizeApiBaseUrl(base));
  const authorization = "Basic " + encodeBase64(user + ":" + password);
  return async (input, signal) => {
    const timeout = AbortSignal.timeout(10000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: deadline,
      headers: {
        "content-type": "application/json",
        authorization,
      },
      body: JSON.stringify(input),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 400) return null;
      throw new Error("Project session exchange unavailable");
    }
    const result = await readProxyResponseJson(response, 8192, deadline);
    if (
      !result || typeof result !== "object" || !("token" in result) ||
      typeof result.token !== "string" ||
      !/^[a-zA-Z0-9._-]{1,3800}$/.test(result.token) || !("expires_in" in result) ||
      typeof result.expires_in !== "number" ||
      !Number.isSafeInteger(result.expires_in) || result.expires_in < 1
    ) throw new Error("Invalid project session response");
    // Fail at the callback instead of restarting the flow on every navigation.
    const proof = await verifyProjectSession(result.token, apiBaseUrl, input.host);
    if (
      !proof || proof.projectId !== input.project_id || proof.independentUntil <= Date.now() / 1000
    ) {
      throw new Error("Unverifiable project session");
    }
    return {
      token: result.token,
      expires_in: result.expires_in,
      sessionDigest: proof.sessionDigest,
    };
  };
}

function redirect(location: string, ...cookies: string[]) {
  const headers = new Headers({
    location,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function refuse(status: number) {
  return new Response("Project session unavailable", {
    status,
    headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

function flowState(cookie: string, origin: string, name: string) {
  const value = readPlatformCookie(cookie, name);
  if (!value) return;
  try {
    const state: unknown = JSON.parse(value);
    if (!Array.isArray(state) || state.length !== 7) return;
    const [verifier, returnPath, projectId, marker, callbackMarker, hostMarker, pageDigests] =
      state;
    if (
      !Array.isArray(pageDigests) || !pageDigests.every((value) =>
        typeof value === "string" && valuePattern.test(value)
      ) ||
      (callbackMarker !== null &&
        (typeof callbackMarker !== "string" || !valuePattern.test(callbackMarker))) ||
      typeof hostMarker !== "string" || !valuePattern.test(hostMarker) ||
      typeof marker !== "string" || !valuePattern.test(marker) ||
      typeof verifier !== "string" || !valuePattern.test(verifier) ||
      typeof returnPath !== "string" || !returnPath.startsWith("/") || typeof projectId !== "string"
    ) return;
    const destination = new URL(returnPath, origin);
    if (
      destination.origin !== origin || destination.pathname === callback || destination.username ||
      destination.password
    ) return;
    return {
      verifier,
      destination,
      projectId,
      marker,
      callbackMarker,
      hostMarker,
      returnPath,
      pageDigests,
    };
  } catch {
    return;
  }
}

/** Intercept the reserved callback before either a renderer or a project error page sees it. */
export async function projectSessionResponse(
  req: Request,
  ctx: ProxyContext,
  exchange: Exchange | undefined,
): Promise<Response | undefined> {
  const match = projectHost(ctx.host);
  if (!match || ctx.isLocalProject) return;
  const url = new URL(req.url);
  const completing = url.pathname === callback;
  const cookie = req.headers.get("cookie") ?? "";
  const protectedRedirect = ctx.error?.status === 302;
  // Use the same canonical HTTPS hostname as the API callback and sign-in
  // builder. A client-supplied Host port must not select a different listener.
  const origin = "https://" + ctx.host;
  const dest = req.headers.get("sec-fetch-dest");
  const navigates = req.method === "GET" && isBrowserNavigation(req) &&
    (dest === null || dest === "document" || dest === "iframe");
  if (completing && ctx.error && ctx.error.status >= 500) return refuse(ctx.error.status);
  if (!navigates || !ctx.projectId) return completing ? refuse(400) : undefined;
  const hostMarker = () => sessionDigest(readPlatformCookie(cookie, HOST_SESSION) ?? "");
  if (!exchange) return completing ? refuse(503) : undefined;
  // Routing strips the final DNS dot, but a browser's host-only cookie jar
  // distinguishes it. Move to the callback hostname before setting state.
  const authority = req.headers.get("host") ?? url.host;
  if (
    !completing && (protectedRedirect || ctx.environment === "preview") &&
    authority.split(":", 1)[0]!.toLowerCase() === ctx.host + "."
  ) {
    return redirect(origin + normalizeProxyOriginFormPath(url.pathname) + url.search);
  }
  if (
    !completing && ctx.error?.status === 403 && ctx.error.switchAccountUrl &&
    readPlatformCookie(cookie, HOST_SESSION)
  ) {
    // Switching accounts on the sign-in host cannot clear this host's proof.
    // Keep the denial intact and let the next navigation reestablish identity.
    const response = createProxyErrorResponse(ctx.error, req);
    response.headers.append("set-cookie", HOST_SESSION + "=; " + attributes + "; Max-Age=0");
    response.headers.set("cache-control", "no-store");
    return response;
  }
  if (completing) {
    const ids = url.searchParams.getAll("state");
    if (ids.length !== 1 || !valuePattern.test(ids[0]!)) return refuse(400);
    const name = SESSION_FLOW + "-" + ids[0];
    const state = flowState(cookie, origin, name);
    const codes = url.searchParams.getAll("code");
    if (
      !state && !ctx.error && ctx.environment === "preview" && url.searchParams.has("begin") &&
      !codes.length && readPlatformCookie(cookie, name) === undefined
    ) {
      // Cookies can be disabled in an embedded preview. The optional
      // exchange must not prevent an already public page from loading.
      const path = url.searchParams.get("return");
      if (!path?.startsWith("/") || !URL.canParse(path, origin)) return refuse(400);
      const destination = new URL(path, origin);
      if (
        destination.origin !== origin || destination.username || destination.password ||
        destination.pathname === callback
      ) return refuse(400);
      destination.searchParams.set("__vf_preview_anonymous", "1");
      return redirect(destination.href);
    }
    if (!state || state.projectId !== ctx.projectId || codes.length > 1) return refuse(400);
    const clear = name + "=; " + attributes + "; Max-Age=0";
    const refuseFlow = (status: number) => {
      const response = refuse(status);
      response.headers.append("set-cookie", clear);
      return response;
    };
    // A previous proof may still be visible on the callback path alone.
    // Yield to a newly installed session only, or the two paths can loop.
    const installed = readPlatformCookie(cookie, HOST_SESSION);
    if (
      installed && !installed.startsWith("anonymous~") &&
      state.hostMarker !== await hostMarker()
    ) {
      return redirect(state.destination.href, clear);
    }
    if (ctx.error && !protectedRedirect && ctx.error.status !== 403) {
      return refuseFlow(ctx.error.status);
    }
    const anonymous = () =>
      redirect(
        state.destination.href,
        clear,
        HOST_SESSION + "=anonymous~" + state.marker + "; " + attributes +
          "; Max-Age=60",
      );

    const onFailure = (status: number) =>
      !ctx.error && ctx.environment === "preview" && !ctx.discloseSourceSnapshot &&
        !ctx.hasProjectSession
        ? anonymous()
        : refuseFlow(status);
    if (url.searchParams.has("begin")) {
      if (codes.length || state.callbackMarker !== null) return refuseFlow(400);
      // Sample the same path before and after the API visit. An application's
      // page can receive a different set of cookies from this callback.
      const target = new URL("https://api." + match[2] + "/auth/project/session");
      target.searchParams.set("host", ctx.host);
      const challenge = await sessionDigest(state.verifier);
      if (await sessionDigest(challenge) !== ids[0]) return refuseFlow(400);
      target.searchParams.set("code_challenge", challenge);
      const pending = encodeURIComponent(
        JSON.stringify([
          state.verifier,
          state.returnPath,
          state.projectId,
          state.marker,
          await sessionChangeMarker(cookie),
          state.hostMarker,
          state.pageDigests,
        ]),
      );
      if (pending.length > 3800) return onFailure(414);
      return redirect(target.href, name + "=" + pending + "; " + attributes + "; Max-Age=120");
    }
    if (!state.callbackMarker) return refuseFlow(400);
    if (!codes.length) {
      if (protectedRedirect || ctx.error?.status === 403) {
        return redirect(
          buildProxyAuthRedirectUrl(state.destination, ctx.host),
          clear,
          HOST_SESSION + "=; " + attributes + "; Max-Age=0",
        );
      }
      return anonymous();
    }
    if (!valuePattern.test(codes[0]!)) return refuseFlow(400);
    try {
      const result = await exchange({
        host: ctx.host,
        project_id: ctx.projectId,
        code: codes[0]!,
        code_verifier: state.verifier,
      }, req.signal);
      if (!result) return onFailure(401);
      // A freshly paired login supersedes both pre-login markers. Losing
      // that cookie on sign-out must invalidate the proof immediately.
      const current = await sessionChangeMarker(cookie);
      const paired = await matchingSession(cookie, result.sessionDigest);
      if (!paired && current !== state.callbackMarker) return onFailure(409);
      // A pairing is continuous only if the page saw that same session or
      // the API just established it. A cookie scoped only to the callback
      // cannot extend access to the page or its assets.
      const pagePaired = state.pageDigests.includes(result.sessionDigest);
      const independent = !paired || (state.callbackMarker === current && !pagePaired);

      // A cookie shared by the page and the callback can be scoped to
      // /_vf when both paths are under it. Require it throughout that
      // subtree, but allow the short proof for assets outside it.
      const page = state.destination.pathname;
      const pairedSubtree = pagePaired && paired && (page === "/_vf" || page.startsWith("/_vf/"));
      const maxAge = independent || pairedSubtree
        ? Math.min(300, result.expires_in)
        : result.expires_in;
      const markers = new Set([current]);
      if (state.callbackMarker === current) {
        markers.add(state.marker);
        if (pairedSubtree) markers.add(await pairedPathMarker("/_vf"));
        if (independent || pairedSubtree) {
          // Other paths can receive any subset, including just the root
          // cookie. These fingerprints cannot grant preview user access.
          for (const digest of [...state.pageDigests, ...await legacySessionDigests(cookie)]) {
            markers.add("+" + digest);
          }
        }
        if (pagePaired && !paired) markers.add(await pairedPathMarker(state.destination.pathname));
        if (paired && !pagePaired) markers.add(await pairedPathMarker(callback));
      }
      const credential = HOST_SESSION + "=" + result.token + "~" + [...markers].join("~");
      if (credential.length > 4000) return onFailure(431);
      return redirect(
        state.destination.href,
        clear,
        credential + "; " + attributes + "; Max-Age=" + maxAge,
      );
    } catch {
      return onFailure(503);
    }
  }
  const preview = !ctx.error && !ctx.projectProbe && ctx.environment === "preview" &&
    !ctx.hasProjectSession && url.searchParams.get("__vf_preview_anonymous") !== "1" &&
    readPlatformCookie(cookie, LEGACY_SESSION) !== undefined &&
    readPlatformCookie(cookie, HOST_SESSION) !== "anonymous~" + await sessionChangeMarker(cookie);
  if (!protectedRedirect && !preview) return;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_")
    .replaceAll("=", "");
  const state = encodeURIComponent(
    JSON.stringify([
      verifier,
      normalizeProxyOriginFormPath(url.pathname) + url.search,
      ctx.projectId,
      await sessionChangeMarker(cookie),
      null,
      await hostMarker(),
      await legacySessionDigests(cookie),
    ]),
  );
  // Reserve the encoded callback digest (43 base64url bytes plus two
  // percent-encoded quotes) in place of null before leaving the page.
  const pendingLength = state.length - "null".length + 43 + 2 * "%22".length;
  if (pendingLength > 3800) return preview ? undefined : refuse(414);
  const target = new URL(callback, origin);
  const id = await sessionDigest(await sessionDigest(verifier));
  if (preview) {
    target.searchParams.set("return", normalizeProxyOriginFormPath(url.pathname) + url.search);
  }
  target.searchParams.set("begin", "1");
  target.searchParams.set("state", id);
  const name = SESSION_FLOW + "-" + id;
  return redirect(target.href, name + "=" + state + "; " + attributes + "; Max-Age=120");
}

/** Applications cannot issue or replace platform cookies in the upstream response. */
export function filterProjectCookies(response: Response) {
  const cookies = response.headers.getSetCookie();
  const kept = cookies.filter((pair) => !isPlatformCookie(pair.split("=", 1)[0]!.trim()));
  if (kept.length === cookies.length) return response;
  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  for (const pair of kept) headers.append("set-cookie", pair);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
