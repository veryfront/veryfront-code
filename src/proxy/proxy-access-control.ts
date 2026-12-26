import { getEnv, getHostEnvExcludingEnvFile } from "#veryfront/platform/compat/process.ts";
import type { AuthProvider } from "../extensions/auth/index.ts";
import { resolve as resolveContract } from "../extensions/contracts.ts";
import { INITIALIZATION_ERROR } from "#veryfront/errors";
import { normalizeProxyOriginFormPath } from "./request-path.ts";
import { normalizeProxyRequestHost } from "./request-host.ts";

export interface ProxyAccessControlLogger {
  debug: (msg: string, extra?: Record<string, unknown>) => void;
  info: (msg: string, extra?: Record<string, unknown>) => void;
  warn: (msg: string, extra?: Record<string, unknown>) => void;
  error: (msg: string, error?: unknown, extra?: Record<string, unknown>) => void;
}

export interface ProtectedProxyEnvironment {
  id?: string;
  name: string;
  protected?: boolean;
}

/** Who a verified token speaks for at the gate, and what it is bound to. */
export interface ProxyPrincipal {
  userId: string;
  /** Present for an environment access token: the one target it may open. */
  environmentAccess?: { projectId: string; environmentId: string };
}

export const ENVIRONMENT_ACCESS_TOKEN_USE = "environment_access";
const ENVIRONMENT_GATE_AUDIENCE = "environment-gate";

function hasGateAudience(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  if (!Object.hasOwn(payload, "aud")) return false;
  const aud = (payload as Record<string, unknown>).aud;
  if (typeof aud === "string") return aud === ENVIRONMENT_GATE_AUDIENCE;
  return Array.isArray(aud) && aud.includes(ENVIRONMENT_GATE_AUDIENCE);
}

/**
 * Reads the principal off a verified payload.
 *
 * A plain user token speaks for its user. An environment access token has to
 * say so twice, by audience and by use, and name both the project and the
 * environment it is bound to; anything that claims only part of that is not a
 * credential this gate issued for and is refused outright.
 */
export function toProxyPrincipal(payload: unknown): ProxyPrincipal | undefined {
  const userId = readOwnString(payload, "userId", 512);
  if (!userId) return undefined;

  const tokenUse = readOwnString(payload, "tokenUse", 64);
  const gateAudience = hasGateAudience(payload);
  if (tokenUse === undefined && !gateAudience) return { userId };
  if (tokenUse !== ENVIRONMENT_ACCESS_TOKEN_USE || !gateAudience) return undefined;

  const projectId = readOwnString(payload, "projectId", 512);
  const environmentId = readOwnString(payload, "environmentId", 512);
  if (!projectId || !environmentId) return undefined;
  return { userId, environmentAccess: { projectId, environmentId } };
}

export interface ProtectedProxyProjectUser {
  id: string;
}

export interface ProxyAccessError {
  status: number;
  message: string;
  redirectUrl?: string;
  /**
   * Sign-in address for a refused, signed-in visitor, so a page can offer to
   * switch account. Built by the same builder as `redirectUrl`.
   */
  switchAccountUrl?: string;
}

function getAuthProvider(): AuthProvider {
  try {
    return resolveContract<AuthProvider>("AuthProvider");
  } catch (cause) {
    throw INITIALIZATION_ERROR.create({
      detail: `The AuthProvider extension contract is unavailable. ` +
        `To enable JWT verification in the proxy, install ext-auth-jwt ` +
        `(scaffold with \`deno task cli extension init ext-auth-jwt\` or add the ` +
        `npm package @veryfront/ext-auth-jwt).`,
      cause,
    });
  }
}

function safeErrorMessage(error: unknown): string {
  try {
    if (!(error instanceof Error)) return "Unknown authentication error";
    const descriptor = Object.getOwnPropertyDescriptor(error, "message");
    return descriptor && "value" in descriptor && typeof descriptor.value === "string"
      ? descriptor.value
      : "Unknown authentication error";
  } catch {
    return "Unknown authentication error";
  }
}

function readOwnString(
  value: unknown,
  key: string,
  maximumCodeUnits: number,
): string | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) return undefined;
    const text = descriptor.value;
    if (typeof text !== "string" || text.length === 0 || text.length > maximumCodeUnits) {
      return undefined;
    }
    for (let index = 0; index < text.length; index++) {
      const codeUnit = text.charCodeAt(index);
      if (codeUnit <= 0x1f || codeUnit === 0x7f) return undefined;
    }
    return text;
  } catch {
    return undefined;
  }
}

function resolveApiJwksUrl(
  apiBaseUrl: string,
  logger?: ProxyAccessControlLogger,
): string | undefined {
  try {
    const base = new URL(apiBaseUrl);
    if (
      (base.protocol !== "http:" && base.protocol !== "https:") ||
      !base.hostname ||
      base.username !== "" ||
      base.password !== ""
    ) {
      throw new TypeError("Proxy API base URL must be a credential-free HTTP(S) URL");
    }
    base.search = "";
    base.hash = "";
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    return new URL(".well-known/jwks.json", base).toString();
  } catch (error) {
    logger?.error("Invalid API base URL for JWKS lookup", error, {
      apiBaseUrl,
    });
    return undefined;
  }
}

export interface VerifiedProjectSession {
  userId: string;
  projectId: string;
  sessionDigest: string;
  independentUntil: number;
}

/** A proxy proof never grants a general API session. */
export async function verifyProjectSession(
  token: string,
  apiBaseUrl: string,
  host: string,
): Promise<VerifiedProjectSession | undefined> {
  const jwks = resolveApiJwksUrl(apiBaseUrl);
  if (!jwks) return;
  try {
    const auth = getAuthProvider();
    const header = auth.decode(token);
    if (
      readOwnString(header, "alg", 16) !== "RS256" ||
      readOwnString(header, "typ", 64) !== "vf-project-session+jwt"
    ) return;
    const payload = await auth.verifyWithJwks(token, jwks, {
      algorithms: ["RS256"],
      audience: "project-proxy",
    });
    const userId = readOwnString(payload, "userId", 512);
    const projectId = readOwnString(payload, "projectId", 512);
    const sessionDigest = readOwnString(payload, "sessionDigest", 43);
    const independentUntil = Object.getOwnPropertyDescriptor(payload, "independentUntil")?.value;
    const exp = Object.getOwnPropertyDescriptor(payload, "exp")?.value;
    if (
      !userId || !projectId || !sessionDigest || sessionDigest.length !== 43 ||
      !Number.isSafeInteger(exp) || exp <= Date.now() / 1000 ||
      !Number.isSafeInteger(independentUntil) || independentUntil > exp ||
      readOwnString(payload, "tokenUse", 64) !== "project_session" ||
      readOwnString(payload, "aud", 64) !== "project-proxy" ||
      readOwnString(payload, "host", 253) !== host
    ) return;
    return { userId, projectId, sessionDigest, independentUntil };
  } catch {
    return;
  }
}

export async function extractUserIdFromToken(
  token: string,
  apiBaseUrl: string,
  log?: ProxyAccessControlLogger,
): Promise<string | undefined> {
  return (await extractProxyPrincipal(token, apiBaseUrl, log))?.userId;
}

export async function extractProxyPrincipal(
  token: string,
  apiBaseUrl: string,
  log?: ProxyAccessControlLogger,
): Promise<ProxyPrincipal | undefined> {
  const auth = getAuthProvider();

  let header: unknown;
  try {
    header = auth.decode(token);
  } catch (error) {
    log?.debug("Failed to decode JWT header", {
      error: safeErrorMessage(error),
    });
    return undefined;
  }
  if (!header) {
    log?.debug("Failed to decode JWT header");
    return undefined;
  }

  const algorithm = readOwnString(header, "alg", 32);

  if (algorithm === "RS256") {
    const jwksUrl = resolveApiJwksUrl(apiBaseUrl, log);
    if (!jwksUrl) return undefined;

    try {
      const payload = await auth.verifyWithJwks(token, jwksUrl, {
        algorithms: ["RS256"],
      });
      return toProxyPrincipal(payload);
    } catch (error) {
      log?.debug("RS256 JWT verification failed", {
        error: safeErrorMessage(error),
      });
      return undefined;
    }
  }

  if (algorithm !== "HS256") {
    log?.debug("Unsupported JWT algorithm", { algorithm: algorithm ?? null });
    return undefined;
  }

  const jwtSecret = getEnv("JWT_SECRET");

  if (!jwtSecret) {
    log?.warn("JWT_SECRET not configured - cannot verify user token");
    return undefined;
  }

  try {
    // ext-auth-jwt reads JWT_SECRET from the environment when no `secret` was
    // passed to the extension factory; the explicit env check above is kept
    // so callers can warn once before attempting verification.
    const payload = await auth.verify(token, { algorithms: ["HS256"] });
    return toProxyPrincipal(payload);
  } catch (error) {
    log?.debug("JWT verification failed", {
      error: safeErrorMessage(error),
    });
    return undefined;
  }
}

/**
 * The platform's own apex domains, most specific first. Each hosts its own
 * sign-in page, and only hosts under one of them count as hosted deployments.
 *
 * A sign-in host is always one of these constants, never a value taken from the
 * request, so a forged Host header cannot redirect a user off-platform.
 */
const SIGN_IN_APEX_DOMAINS = ["veryfront.org", "veryfront.com"] as const;
const DEFAULT_SIGN_IN_APEX = "veryfront.com";

/**
 * Build the Studio sign-in URL for a protected proxy request.
 *
 * Customer proxy deployments may configure a trusted Studio origin. Matching
 * project hosts receive an absolute HTTPS return URL bound to that configured
 * hostname; untrusted request hosts receive only a sanitized path and query.
 */
const NativeURL = URL;
const NativeEncodeURIComponent = encodeURIComponent;
const IntrinsicReflectApply = Reflect.apply;
const StringPrototypeEndsWith = String.prototype.endsWith;
const StringPrototypeCharCodeAt = String.prototype.charCodeAt;
const URLProtocolGetter = Object.getOwnPropertyDescriptor(NativeURL.prototype, "protocol")!.get!;
const URLUsernameGetter = Object.getOwnPropertyDescriptor(NativeURL.prototype, "username")!.get!;
const URLPasswordGetter = Object.getOwnPropertyDescriptor(NativeURL.prototype, "password")!.get!;
const URLHostnameGetter = Object.getOwnPropertyDescriptor(NativeURL.prototype, "hostname")!.get!;
const URLPortGetter = Object.getOwnPropertyDescriptor(NativeURL.prototype, "port")!.get!;
const URLPathnameGetter = Object.getOwnPropertyDescriptor(NativeURL.prototype, "pathname")!.get!;
const URLSearchGetter = Object.getOwnPropertyDescriptor(NativeURL.prototype, "search")!.get!;
const URLHashGetter = Object.getOwnPropertyDescriptor(NativeURL.prototype, "hash")!.get!;

function stringEndsWith(value: string, search: string): boolean {
  return IntrinsicReflectApply(StringPrototypeEndsWith, value, [search]) as boolean;
}

function urlProtocol(url: URL): string {
  return IntrinsicReflectApply(URLProtocolGetter, url, []) as string;
}

function urlUsername(url: URL): string {
  return IntrinsicReflectApply(URLUsernameGetter, url, []) as string;
}

function urlPassword(url: URL): string {
  return IntrinsicReflectApply(URLPasswordGetter, url, []) as string;
}

function urlHostname(url: URL): string {
  return IntrinsicReflectApply(URLHostnameGetter, url, []) as string;
}

function urlPort(url: URL): string {
  return IntrinsicReflectApply(URLPortGetter, url, []) as string;
}

function urlPathname(url: URL): string {
  return IntrinsicReflectApply(URLPathnameGetter, url, []) as string;
}

function urlSearch(url: URL): string {
  return IntrinsicReflectApply(URLSearchGetter, url, []) as string;
}

function urlHash(url: URL): string {
  return IntrinsicReflectApply(URLHashGetter, url, []) as string;
}

function isTrustedProxyReturnHost(requestHostname: string, configuredHostname: string): boolean {
  return requestHostname === configuredHostname ||
    stringEndsWith(requestHostname, `.${configuredHostname}`);
}

/**
 * Whether every dot-separated label is non-empty and made of `a-z`, `0-9` and
 * `-` only: the rule `isHostedVeryfrontDomain` applies in the domain parser.
 * The host parser accepts names such as `a..veryfront.com`, `x_y.veryfront.com`
 * and `evil.tld;.veryfront.com`; none of them names a deployment.
 *
 * Written against captured intrinsics like the rest of this boundary, so it
 * holds after a String or RegExp method is patched. The lock test in
 * `proxy-access-control.test.ts` fails if the two rules drift apart.
 */
function hasWellFormedHostLabels(hostname: string): boolean {
  let labelLength = 0;
  for (let index = 0; index < hostname.length; index++) {
    const code = IntrinsicReflectApply(StringPrototypeCharCodeAt, hostname, [index]) as number;
    if (code === 0x2e) {
      if (labelLength === 0) return false;
      labelLength = 0;
      continue;
    }
    const isLowerAlpha = code >= 0x61 && code <= 0x7a;
    const isDigit = code >= 0x30 && code <= 0x39;
    if (!isLowerAlpha && !isDigit && code !== 0x2d) return false;
    labelLength++;
  }
  return labelLength > 0;
}

/**
 * The platform apex a host is, or sits under as a hosted deployment, if any.
 *
 * Staging serves `*.veryfront.org` (it resolves to cname.veryfront.org, like the
 * staging API); production serves `*.veryfront.com`. A custom domain, or any
 * other host, has none.
 */
function resolveHostedApex(hostname: string): string | undefined {
  for (const apex of SIGN_IN_APEX_DOMAINS) {
    if (isTrustedProxyReturnHost(hostname, apex)) return apex;
  }
  return undefined;
}

/** Parse operator configuration once; request handling retains only immutable strings. */
export function createProxyAuthRedirectBuilder(configuredOrigin?: string) {
  let origin: string | undefined;
  let hostname = "";
  let port = "";
  if (configuredOrigin) {
    let signInOrigin: URL;
    try {
      signInOrigin = new NativeURL(configuredOrigin);
    } catch {
      throw INITIALIZATION_ERROR.create({
        detail: "VERYFRONT_PROXY_SIGN_IN_ORIGIN must be an HTTPS origin",
      });
    }
    if (
      urlProtocol(signInOrigin) !== "https:" || urlUsername(signInOrigin) ||
      urlPassword(signInOrigin) ||
      urlPathname(signInOrigin) !== "/" || urlSearch(signInOrigin) || urlHash(signInOrigin)
    ) {
      throw INITIALIZATION_ERROR.create({
        detail:
          "VERYFRONT_PROXY_SIGN_IN_ORIGIN must be an HTTPS origin without credentials, path, query or fragment",
      });
    }
    hostname = normalizeProxyRequestHost(urlHostname(signInOrigin));
    port = urlPort(signInOrigin);
    origin = `https://${hostname}${port ? `:${port}` : ""}`;
  }
  return (url: URL, routedHost?: string): string => {
    const requestHostname = normalizeProxyRequestHost(routedHost ?? urlHostname(url));
    const safePath = normalizeProxyOriginFormPath(urlPathname(url));
    const returnPath = safePath + urlSearch(url);
    if (origin) {
      const trustedHost = isTrustedProxyReturnHost(requestHostname, hostname);
      const projectOrigin = trustedHost
        ? `https://${requestHostname}${port ? `:${port}` : ""}`
        : "";
      const returnTarget = projectOrigin + returnPath;
      return `${origin}/sign-in?from=${NativeEncodeURIComponent(returnTarget)}`;
    }

    // Every hosted deployment signs in on its own apex and returns to its own
    // host. Sign-in used to be hardcoded to production: a staging visitor got a
    // veryfront.com cookie that never reaches a veryfront.org host. The return
    // address used to be absolute for production hosts only: a visitor to any
    // other environment host landed on Studio instead of the app.
    //
    // The absolute address is rebuilt from the normalized platform hostname and
    // the already-sanitized path, never from the raw request URL, so userinfo,
    // a port or a `//host` path cannot smuggle a foreign target into `from`.
    // A custom domain keeps a path-only `from` (open-redirect hardening).
    // The bare apex is the sign-in host itself, so a path is already complete.
    // A name that is not made of well-formed labels (`a..veryfront.com`,
    // `x_y.veryfront.com`) is no deployment host and keeps the path too.
    const hostedApex = resolveHostedApex(requestHostname);
    const returnTarget = hostedApex && requestHostname !== hostedApex &&
        hasWellFormedHostLabels(requestHostname)
      ? `https://${requestHostname}${returnPath}`
      : returnPath;
    const signInApex = hostedApex ?? DEFAULT_SIGN_IN_APEX;
    return `https://${signInApex}/sign-in?from=${NativeEncodeURIComponent(returnTarget)}`;
  };
}

const operatorRedirectBuilder = createProxyAuthRedirectBuilder(
  getHostEnvExcludingEnvFile("VERYFRONT_PROXY_SIGN_IN_ORIGIN"),
);

export function buildProxyAuthRedirectUrl(url: URL, routedHost?: string): string {
  return operatorRedirectBuilder(url, routedHost);
}

export function isProjectMember(
  users: ProtectedProxyProjectUser[] | undefined,
  userId: string | undefined,
): boolean {
  if (!users || !userId) return false;
  return users.some((u) => u.id === userId);
}

export async function checkProtectedProxyAccess(input: {
  url: URL;
  /** Canonical hostname used for project routing and authorization. */
  requestHost?: string;
  matchingEnv: ProtectedProxyEnvironment | undefined;
  /** The project the matching environment belongs to, for bound tokens. */
  projectId?: string;
  userToken: string | VerifiedProjectSession | undefined;
  users: ProtectedProxyProjectUser[] | undefined;
  apiBaseUrl: string;
  logger?: ProxyAccessControlLogger;
  logContext?: Record<string, unknown>;
  isSignedInternalControlPlaneRequest: boolean;
  extractPrincipal?: (
    token: string,
    apiBaseUrl: string,
    log?: ProxyAccessControlLogger,
  ) => Promise<ProxyPrincipal | undefined>;
}): Promise<ProxyAccessError | null> {
  const {
    apiBaseUrl,
    logger,
    matchingEnv,
    url,
    userToken,
    users,
  } = input;
  const logContext = input.logContext ?? {};

  if (!matchingEnv?.protected) return null;

  if (input.isSignedInternalControlPlaneRequest) {
    logger?.debug(
      "Allowing signed internal control-plane request through protected environment",
      {
        ...logContext,
        environmentName: matchingEnv.name,
        pathname: url.pathname,
      },
    );
    return null;
  }

  if (!userToken) {
    const redirectUrl = buildProxyAuthRedirectUrl(url, input.requestHost);
    logger?.info("Protected environment requires authentication", {
      ...logContext,
      environmentName: matchingEnv.name,
      pathname: url.pathname,
    });
    return { status: 302, message: "Authentication required", redirectUrl };
  }

  const resolvePrincipal = input.extractPrincipal ?? extractProxyPrincipal;
  let principal: ProxyPrincipal | undefined;
  if (typeof userToken === "string") {
    principal = await resolvePrincipal(userToken, apiBaseUrl, logger);
  } else if (userToken.projectId === input.projectId) {
    principal = { userId: userToken.userId };
  }
  if (!principal) {
    const redirectUrl = buildProxyAuthRedirectUrl(url, input.requestHost);
    logger?.info("Could not extract userId from token", {
      ...logContext,
      environmentName: matchingEnv.name,
      pathname: url.pathname,
    });
    return { status: 302, message: "Authentication required", redirectUrl };
  }
  const { userId, environmentAccess } = principal;
  if (environmentAccess) {
    // A bound token opens the one environment it names, nothing else. An
    // environment the proxy cannot identify fails closed.
    const boundElsewhere = input.projectId === undefined ||
      environmentAccess.projectId !== input.projectId ||
      matchingEnv.id === undefined ||
      environmentAccess.environmentId !== matchingEnv.id;
    if (boundElsewhere) {
      logger?.info("Environment access token is bound to another target", {
        ...logContext,
        environmentName: matchingEnv.name,
        userId,
      });
      return {
        status: 403,
        message: "Access denied",
        switchAccountUrl: buildProxyAuthRedirectUrl(url, input.requestHost),
      };
    }
  }
  if (!isProjectMember(users, userId)) {
    logger?.info("User is not a member of the project", {
      ...logContext,
      environmentName: matchingEnv.name,
      userId,
    });
    return {
      status: 403,
      message: "Access denied",
      switchAccountUrl: buildProxyAuthRedirectUrl(url, input.requestHost),
    };
  }

  return null;
}
