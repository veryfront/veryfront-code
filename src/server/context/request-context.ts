import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import {
  INGRESS_API_TOKEN_HEADER,
  readIngressCredential,
  readIngressHeader,
} from "#veryfront/security/http/ingress-credentials.ts";
import { parseProjectDomain } from "../utils/domain-parser.ts";
import { getClassificationRequestHost } from "../utils/request-host.ts";

// Identity stays host-owned after project modules run in this process.
const apply = Reflect.apply;
const StringTrim = String.prototype.trim;

export interface RequestContext {
  token: string;
  slug: string;
  branch: string | null;
  mode: "preview" | "production";
}

export interface CreateRequestContextOptions {
  /** Whether the request has already passed the proxy trust check. */
  proxyTrusted?: boolean;
  /**
   * Whether a missing request credential may use the standalone host API
   * token. Shared proxy requests must set this to false so attacker-selected
   * project identity is never combined with a host credential.
   */
  allowHostTokenFallback?: boolean;
}

export function createRequestContext(
  req: Request,
  options: CreateRequestContextOptions = {},
): RequestContext {
  // x-forwarded-host is only trustworthy when the operator has explicitly opted
  // into trusting forwarded headers. A direct-access attacker cannot set this
  // env var, so gating on it prevents Host / preview-mode spoofing via a
  // client-supplied x-forwarded-host (VULN-SRV-1 / VULN-SRV-2). Dispatch-JWS
  // trust requires async verification, so the runtime handler passes that
  // request-scoped result through options. Direct callers fail closed unless
  // the operator explicitly trusts forwarded headers.
  const trustProxy = options.proxyTrusted ??
    getHostEnv("VERYFRONT_TRUST_FORWARDED_HEADERS") === "1";
  // The classification host is normalized (lowercase, no trailing root dot), so
  // `PROJECT.PREVIEW.EXAMPLE.` is still a preview host.
  const effectiveHost = getClassificationRequestHost(req, undefined, trustProxy);
  const parsed = parseProjectDomain(effectiveHost);
  const headerProjectSlug = apply(StringTrim, readIngressHeader(req, "x-project-slug") ?? "", []) ||
    undefined;

  // Mode derives from server-trusted signals only. The `x-environment` header
  // is client-controlled and must NOT be able to flip a production request
  // into preview mode (VULN-SRV-1 / VULN-SRV-2). Preview is determined by the
  // HTTP Host / X-Forwarded-Host. Those are terminated at the edge proxy and
  // are the same signal used for routing, so they're the correct source of
  // truth.
  const mode: "preview" | "production" =
    parsed.environment === "preview" || effectiveHost.includes(".preview.")
      ? "preview"
      : "production";

  return {
    // Framework-owned token: bypass project env overlay so proxy mode works
    // when a remote project overlay is active.
    token: readIngressCredential(req, INGRESS_API_TOKEN_HEADER) ??
      (options.allowHostTokenFallback === false ? "" : getHostEnv("VERYFRONT_API_TOKEN") ?? ""),
    slug: headerProjectSlug ?? parsed.slug ?? "",
    branch: parsed.branch,
    mode,
  };
}

export function getCacheStrategy(
  ctx: RequestContext,
  isLocalProject?: boolean,
): "none" | "invalidate" | "immutable" {
  if (isLocalProject) return "none";
  if (ctx.mode === "preview") return "invalidate";
  return "immutable";
}

export function shouldEnableCache(ctx: RequestContext, isLocalProject?: boolean): boolean {
  return getCacheStrategy(ctx, isLocalProject) === "immutable";
}

export function shouldUseNoCacheHeaders(ctx?: RequestContext, isLocalProject?: boolean): boolean {
  if (!ctx || isLocalProject) return true;
  return ctx.mode === "preview";
}
