import { requestRecord } from "../utils/request-record.ts";
import { previewBranchIds } from "#veryfront/utils/preview-branch.ts";
/**
 * Project Resolution Module
 *
 * Handles project slug resolution from various sources:
 * - Request headers (x-project-slug, x-project-id, etc.)
 * - Domain parsing (*.veryfront.com subdomains)
 * - API domain lookup (custom domains)
 * - Config file defaults
 *
 * @module server/runtime-handler/project-resolution
 */

import { getBaseLogger } from "#veryfront/utils";
import type { VeryfrontConfig } from "#veryfront/config";
import { type ParsedDomain, parseProjectDomain } from "../utils/domain-parser.ts";
import {
  type DomainLookupResult,
  getEnvironmentType,
  lookupProjectByDomain,
} from "../utils/domain-lookup.ts";
import { parseProxyEnvironment, type ProxyEnvironment } from "./proxy-environment.ts";
import { SpanNames, withSpan } from "./tracing.ts";
import { isInternalHost } from "./request-utils.ts";
import { getClassificationRequestHost } from "../utils/request-host.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import { decodeIdentityHeaderValue } from "#veryfront/utils/header-identity.ts";

// Source labels remain host-owned after project modules run in this process.
const apply = Reflect.apply;
const StringTrim = String.prototype.trim;
export function normalizeIdentityLabel(value: string | null | undefined): string | undefined {
  return value ? apply(StringTrim, value, []) || undefined : undefined;
}

const baseLogger = getBaseLogger("SERVER");

const logger = baseLogger.component("project-resolution");

/**
 * Injection interface for testing project resolution dependencies
 */
interface ProjectResolutionDeps {
  lookupProjectByDomain?: typeof lookupProjectByDomain;
  parseProjectDomain?: typeof parseProjectDomain;
  getEnvironmentType?: typeof getEnvironmentType;
}

let injectedDeps: ProjectResolutionDeps | null = null;

/**
 * Inject dependencies for testing. Pass null to reset to defaults.
 */
export function __injectDepsForTests(deps: ProjectResolutionDeps | null): void {
  injectedDeps = deps;
}

function getDeps(): Required<ProjectResolutionDeps> {
  return {
    lookupProjectByDomain: injectedDeps?.lookupProjectByDomain ?? lookupProjectByDomain,
    parseProjectDomain: injectedDeps?.parseProjectDomain ?? parseProjectDomain,
    getEnvironmentType: injectedDeps?.getEnvironmentType ?? getEnvironmentType,
  };
}

/** The label a trusted proxy encoded in an identity header. */
export function parseIdentityLabelHeader(value: string | null | undefined): string | undefined {
  return normalizeIdentityLabel(decodeIdentityHeaderValue(value ?? null));
}

interface RequestHeaders {
  /** Project slug from x-project-slug header */
  projectSlug: string | undefined;
  /** Project ID from x-project-id header */
  projectId: string | undefined;
  /** Release ID from x-release-id header */
  releaseId: string | undefined;
  /** Branch ID from x-branch-id header */
  branchId: string | undefined;
  /** Branch name from x-branch-name header */
  branchName: string | undefined;
  /** Project default branch name from x-default-branch-name header */
  defaultBranchName: string | undefined;
  /** Environment from x-environment header */
  environment: string | undefined;
  /** Environment ID from x-environment-id header (for env var resolution) */
  environmentId: string | undefined;
  /** Canonical environment name paired with x-environment-id by the trusted proxy */
  environmentName: string | undefined;
  /** Token from authorization header */
  token: string | undefined;
  /** Content source ID from x-content-source-id header */
  contentSourceId: string | undefined;
  /** Project path from x-project-path header */
  projectPath: string | undefined;
}

function trustForwardedHeaders(): boolean {
  return getHostEnv("VERYFRONT_TRUST_FORWARDED_HEADERS") === "1";
}

function getEffectiveHost(req: Request, url: URL, proxyTrusted?: boolean): string {
  // x-forwarded-host is client-controlled and only trustworthy behind a trusted
  // upstream proxy. Honour it only after the operator opt-in; otherwise fall
  // back to Host. Signed application requests are not general proxy authority.
  return getClassificationRequestHost(req, url, proxyTrusted ?? trustForwardedHeaders());
}

/**
 * Extract project-related headers from a request.
 *
 * When `x-project-slug` is absent or blank, the slug is derived from
 * the effective host (x-forwarded-host > host header > url.host) via
 * domain parsing. This allows proxy-forwarded requests to resolve
 * project context from the hostname alone.
 */
export function extractRequestHeaders(
  req: Request,
  url: URL,
  proxyTrusted?: boolean,
  identityHeadersTrusted = proxyTrusted === true,
  directMetadataTrusted = true,
): RequestHeaders {
  const host = getEffectiveHost(req, url, proxyTrusted);
  const parsedDomain = parseProjectDomain(host);
  const projectSlugHeader = directMetadataTrusted
    ? normalizeIdentityLabel(req.headers.get("x-project-slug"))
    : undefined;
  // The Veryfront proxy sends the resolved mode in a header on both HTTP
  // and WebSocket hops. Standalone forwarding only affects host resolution.
  const environment = proxyTrusted === true
    ? req.headers.get("x-environment") ?? undefined
    : undefined;

  // Local and eval callers supply direct metadata. A configured standalone
  // production listener uses operator settings instead of request metadata.
  return {
    projectSlug: projectSlugHeader ?? parsedDomain.slug ?? undefined,
    projectId: identityHeadersTrusted ? req.headers.get("x-project-id") ?? undefined : undefined,
    releaseId: directMetadataTrusted ? req.headers.get("x-release-id") ?? undefined : undefined,
    branchId: identityHeadersTrusted ? req.headers.get("x-branch-id") ?? undefined : undefined,
    branchName: identityHeadersTrusted
      ? normalizeIdentityLabel(decodeIdentityHeaderValue(req.headers.get("x-branch-name")))
      : undefined,
    defaultBranchName: identityHeadersTrusted
      ? normalizeIdentityLabel(decodeIdentityHeaderValue(req.headers.get("x-default-branch-name")))
      : undefined,
    environment,
    environmentId: identityHeadersTrusted
      ? req.headers.get("x-environment-id") ?? undefined
      : undefined,
    environmentName: identityHeadersTrusted
      ? parseIdentityLabelHeader(req.headers.get("x-environment-name"))
      : undefined,
    token: undefined, // Extracted separately from request context
    contentSourceId: directMetadataTrusted
      ? req.headers.get("x-content-source-id") ?? undefined
      : undefined,
    projectPath: directMetadataTrusted ? req.headers.get("x-project-path") ?? undefined : undefined,
  };
}

interface ProjectResolutionResult {
  /** Resolved project slug */
  projectSlug: string | undefined;
  /** Resolved project ID */
  projectId: string | undefined;
  /** Resolved release ID */
  releaseId: string | undefined;
  /** Environment name (e.g., "staging") */
  environmentName: string | undefined;
  /** Resolved proxy environment (preview/production) */
  proxyEnv: ProxyEnvironment | undefined;
  /** Parsed domain information */
  parsedDomain: ParsedDomain;
  /** The host names an environment by ID that this server could not match. */
  isUnknownEnvironmentAddress?: boolean;
}

interface ProjectResolutionOptions {
  /** Config from veryfront.config.ts */
  config: VeryfrontConfig | undefined;
  /** Request context from createRequestContext */
  reqCtx: {
    slug: string | undefined;
    mode: "preview" | "production" | undefined;
    branch: string | null | undefined;
    token: string | undefined;
  };
  /** Default project slug for standalone mode */
  defaultProjectSlug: string | undefined;
  /** Default project ID for standalone mode */
  defaultProjectId: string | undefined;
  /** Default release ID for standalone mode */
  defaultReleaseId?: string | undefined;
  /** WS slug override from query param */
  wsSlugOverride: string | undefined;
  /** Whether the request has already passed the proxy trust check. */
  proxyTrusted?: boolean;
}

/**
 * Whether a domain lookup may answer for the host. An address that names an
 * environment by ID accepts only that environment of the project being served.
 */
function servesEnvironmentAddress(
  { environmentAddress }: ParsedDomain,
  projectSlug: string | undefined,
  lookup: DomainLookupResult,
): boolean {
  if (environmentAddress === undefined) return true;
  return environmentAddress !== null &&
    (!projectSlug || lookup.project_slug === projectSlug) &&
    lookup.project_id === environmentAddress.projectId &&
    lookup.environment?.id === environmentAddress.environmentId;
}

/**
 * Resolve project information from multiple sources.
 *
 * Priority order:
 * 1. Request headers (x-project-slug, etc.)
 * 2. WebSocket slug override (query param)
 * 3. Config file defaults
 * 4. Domain parsing (*.veryfront.com)
 * 5. API domain lookup (custom domains)
 */
export async function resolveProject(
  req: Request,
  url: URL,
  headers: RequestHeaders,
  opts: ProjectResolutionOptions,
): Promise<ProjectResolutionResult> {
  const host = getEffectiveHost(req, url, opts.proxyTrusted);

  const deps = getDeps();
  const parsedDomain = deps.parseProjectDomain(host);
  if (opts.proxyTrusted && previewBranchIds(parsedDomain)) {
    parsedDomain.slug = opts.reqCtx.slug ?? null;
    parsedDomain.branch = opts.reqCtx.branch ?? null;
  }
  // The proxy guard has matched both IDs in the address to the trusted identity.
  if (opts.proxyTrusted && parsedDomain.environmentAddress) {
    parsedDomain.slug = opts.reqCtx.slug ?? null;
  }
  const configuredSlug = opts.config?.fs?.veryfront?.projectSlug;
  const resolvedSlugBeforeDefault = opts.reqCtx.slug || opts.wsSlugOverride || configuredSlug;

  // Initial resolution from headers/config/context
  // Use || for slug (empty string should fall through to defaults)
  let projectSlug = resolvedSlugBeforeDefault || opts.defaultProjectSlug;
  // Only apply defaultProjectId when the resolved slug matches the default
  // or no slug was resolved at all. Suppressing the ID when a *different*
  // slug was resolved prevents cache/invalidation state splits.
  const slugMatchesDefault = !resolvedSlugBeforeDefault ||
    resolvedSlugBeforeDefault === opts.defaultProjectSlug;
  let projectId: string | undefined = headers.projectId ??
    (slugMatchesDefault ? opts.defaultProjectId : undefined);
  let releaseId: string | undefined = headers.releaseId ?? opts.defaultReleaseId;
  let environmentName: string | undefined = headers.environmentName;
  let proxyEnv = parseProxyEnvironment(headers.environment ?? null);

  const { environmentAddress } = parsedDomain;
  let isUnknownEnvironmentAddress = environmentAddress !== undefined &&
    (environmentAddress === null ||
      headers.projectId !== environmentAddress.projectId ||
      headers.environmentId !== environmentAddress.environmentId);

  const shouldSkipDomainLookup = isInternalHost(host);

  // Custom domain lookup
  if (
    !projectSlug &&
    !parsedDomain.isVeryfrontDomain &&
    opts.config?.fs?.veryfront &&
    !shouldSkipDomainLookup
  ) {
    const effectiveToken = opts.reqCtx.token ?? opts.config.fs.veryfront.apiToken ?? "";
    const baseUrl = opts.config.fs.veryfront.apiBaseUrl ?? "https://api.veryfront.com";

    if (effectiveToken) {
      logger.debug("Custom domain detected, looking up project", {
        host,
      });

      const lookupResult = await withSpan(
        SpanNames.DOMAIN_LOOKUP,
        () =>
          deps.lookupProjectByDomain(host, {
            apiBaseUrl: baseUrl,
            apiToken: effectiveToken,
          }),
        { "domain.host": host },
      );

      if (lookupResult) {
        projectSlug = lookupResult.project_slug;
        projectId = projectId ?? lookupResult.project_id;
        releaseId = releaseId ?? lookupResult.release_id ?? undefined;
        environmentName = lookupResult.environment?.name;

        if (!proxyEnv) proxyEnv = deps.getEnvironmentType(lookupResult);

        logger.debug("Domain lookup successful", {
          domain: host,
          projectSlug: lookupResult.project_slug,
          projectId: lookupResult.project_id,
          environment: proxyEnv,
        });
      } else {
        logger.warn("No project found for domain", { host });
      }
    }
  }

  // Veryfront domain release lookup (for production domains without releaseId)
  // Check headers.releaseId to skip if proxy already resolved it
  const proxyAlreadyResolvedRelease = !!headers.releaseId;

  if (
    parsedDomain.isVeryfrontDomain &&
    parsedDomain.isDraft === false &&
    (projectSlug || environmentAddress) &&
    !releaseId &&
    !proxyAlreadyResolvedRelease &&
    opts.config?.fs?.veryfront &&
    !shouldSkipDomainLookup
  ) {
    const effectiveToken = opts.reqCtx.token ?? opts.config.fs.veryfront.apiToken ?? "";
    const baseUrl = opts.config.fs.veryfront.apiBaseUrl ?? "https://api.veryfront.com";

    if (effectiveToken) {
      const lookupResult = await withSpan(
        SpanNames.DOMAIN_RELEASE_LOOKUP,
        () =>
          deps.lookupProjectByDomain(host, {
            apiBaseUrl: baseUrl,
            apiToken: effectiveToken,
          }),
        { "domain.host": host, "domain.project_slug": projectSlug ?? "unknown" },
      );

      if (
        lookupResult?.release_id &&
        servesEnvironmentAddress(parsedDomain, projectSlug, lookupResult)
      ) {
        projectSlug ||= lookupResult.project_slug;
        releaseId = lookupResult.release_id;
        projectId = lookupResult.project_id;
        environmentName = environmentName ?? lookupResult.environment?.name;
        proxyEnv = "production";
        isUnknownEnvironmentAddress = false;

        logger.debug("Veryfront domain release lookup successful", {
          projectSlug,
          releaseId,
          projectId,
        });
      }
    }
  }

  return requestRecord({
    projectSlug,
    projectId,
    releaseId,
    environmentName,
    proxyEnv,
    parsedDomain,
    isUnknownEnvironmentAddress,
  });
}

// Re-export for convenience
export { type ParsedDomain, parseProjectDomain } from "../utils/domain-parser.ts";
export { parseProxyEnvironment, type ProxyEnvironment } from "./proxy-environment.ts";
