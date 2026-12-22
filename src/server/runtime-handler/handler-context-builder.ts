/**
 * Handler Context Builder Module
 *
 * Builds the HandlerContext object that is passed to all route handlers.
 * Combines information from various sources into a unified context.
 *
 * @module server/runtime-handler/handler-context-builder
 */

import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import type { SecurityConfig } from "#veryfront/types";

/** CSP user header type (from SecurityConfigLoader, string or null) */
import type { ParsedDomain } from "../utils/domain-parser.ts";
import type { HandlerContext } from "../handlers/types.ts";
import type { RouteRegistry } from "#veryfront/routing/registry/index.ts";
import { buildEnrichedContext } from "../context/enriched-context.ts";
import { computeContentSourceId } from "#veryfront/cache/keys.ts";
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";
import { getTrustedProxyApplicationIdentityHeaderNames } from "#veryfront/security/application-auth/trusted-proxy.ts";

export interface HandlerContextOptions {
  /** Project directory */
  projectDir: string;
  /** Runtime adapter */
  adapter: RuntimeAdapter;
  /** Security config */
  securityConfig: SecurityConfig | null;
  /** Browser-visible HTTP(S) origin resolved at the trusted request boundary. */
  requestOrigin: string | null;
  /** CSP user header */
  /** Debug mode */
  debug: boolean | undefined;
  /** Veryfront config */
  config: VeryfrontConfig | undefined;
  /** Parsed domain info */
  parsedDomain: ParsedDomain;
  /** Project slug */
  projectSlug: string | undefined;
  /** Project ID */
  projectId: string | undefined;
  /** Release ID */
  releaseId: string | undefined;
  /** Canonical branch ID from the trusted proxy boundary. */
  branchId?: string;
  /** Canonical branch name from the trusted proxy boundary. */
  branchName?: string;
  /** Canonical project default branch name from the trusted proxy boundary. */
  defaultBranchName?: string;
  /** Proxy token (undefined for local projects) */
  proxyToken: string | undefined;
  /** Environment name */
  environmentName: string | undefined;
  /** Resolved environment */
  resolvedEnvironment: "preview" | "production";
  /** Request context (from createRequestContext) */
  requestContext: import("../context/request-context.ts").RequestContext;
  /** Route registry */
  routeRegistry: RouteRegistry;
  /** Whether this is a local project */
  isLocalProject: boolean;
  /** Narrow host-owned capability for project-code execution. */
  allowHostProjectCodeExecution?: boolean;
  /** Project the operator pinned this runtime to, fixed when the server starts. */
  dedicatedProjectId?: string;
  /** Operator opt-in for shared account agents on an unpinned runtime, fixed when the server starts. */
  sharedAccountAgents?: boolean;
  /** Whether this request is executing in the shared multi-project proxy runtime. */
  isProxyMode: boolean;
  /** Module server URL */
  moduleServerUrl: string | undefined;
  /** Canonical environment ID resolved at the operator-authenticated proxy boundary. */
  environmentId: string | undefined;
  /** Verified application identity admitted by the host-owned auth boundary. */
  applicationIdentity?: ApplicationIdentity | null;
  /** Application-auth identity headers to strip before project code sees the request. */
  applicationIdentityHeaderNames?: readonly string[];
  /** Skip render-specific enriched context requirements for non-render control-plane routes */
  skipEnrichedContext?: boolean;
  /**
   * Prepares the authenticated hosted evaluation context for this request.
   * Supplied only for shared multi-project runtimes.
   */
  prepareHostedConfigContext?: HandlerContext["prepareHostedConfigContext"];
}

function configuredApplicationIdentityHeaderNames(
  securityConfig: SecurityConfig | null,
): readonly string[] {
  const trustedProxy = securityConfig?.auth?.trustedProxy;
  return trustedProxy === undefined
    ? []
    : getTrustedProxyApplicationIdentityHeaderNames(trustedProxy);
}

/**
 * Build the HandlerContext for route handlers.
 */
export function buildHandlerContext(opts: HandlerContextOptions): HandlerContext {
  const contentSourceId = opts.skipEnrichedContext ? undefined : computeContentSourceId(
    opts.isLocalProject,
    opts.resolvedEnvironment,
    opts.requestContext.branch,
    opts.releaseId,
  );

  // Build enriched context if we have config and project slug
  const enrichedContext = !opts.skipEnrichedContext && opts.config && opts.projectSlug &&
      contentSourceId
    ? buildEnrichedContext({
      projectId: opts.projectId ?? opts.projectSlug,
      projectSlug: opts.projectSlug,
      projectDir: opts.projectDir,
      token: opts.isLocalProject ? "" : (opts.proxyToken ?? ""),
      environment: opts.resolvedEnvironment,
      branch: opts.requestContext.branch,
      isLocalProject: opts.isLocalProject,
      allowHostProjectCodeExecution: opts.allowHostProjectCodeExecution,
      contentSourceId,
      parsedDomain: opts.parsedDomain,
      adapter: opts.adapter,
      config: opts.config,
      releaseId: opts.releaseId,
      environmentName: opts.environmentName,
      moduleServerUrl: opts.moduleServerUrl,
      debug: opts.debug,
    })
    : undefined;

  return {
    projectDir: opts.projectDir,
    adapter: opts.adapter,
    moduleServerUrl: opts.moduleServerUrl,
    securityConfig: opts.securityConfig,
    requestOrigin: opts.requestOrigin,
    debug: opts.debug,
    config: opts.config,
    parsedDomain: opts.parsedDomain,
    projectSlug: opts.projectSlug,
    projectId: opts.projectId,
    releaseId: opts.releaseId,
    branchId: opts.branchId,
    branchName: opts.branchName,
    defaultBranchName: opts.defaultBranchName,
    proxyToken: opts.isLocalProject ? undefined : opts.proxyToken,
    environmentName: opts.environmentName,
    resolvedEnvironment: opts.resolvedEnvironment,
    requestContext: { ...opts.requestContext, mode: opts.resolvedEnvironment },
    routeRegistry: opts.routeRegistry,
    isLocalProject: opts.isLocalProject,
    allowHostProjectCodeExecution: opts.allowHostProjectCodeExecution,
    dedicatedProjectId: opts.dedicatedProjectId,
    sharedAccountAgents: opts.sharedAccountAgents,
    isProxyMode: opts.isProxyMode,
    environmentId: opts.environmentId,
    applicationIdentity: opts.applicationIdentity ?? null,
    applicationIdentityHeaderNames: opts.applicationIdentityHeaderNames ??
      configuredApplicationIdentityHeaderNames(opts.securityConfig),
    prepareHostedConfigContext: opts.prepareHostedConfigContext,
    enriched: enrichedContext,
  };
}

/**
 * Build a minimal context for monitoring endpoints.
 */
export function buildMinimalContext(
  projectDir: string,
  adapter: RuntimeAdapter,
  securityConfig: SecurityConfig | null,
  debug: boolean | undefined,
  config: VeryfrontConfig | undefined,
  requestOrigin?: string | null,
): HandlerContext {
  return {
    projectDir,
    adapter,
    securityConfig,
    debug,
    config,
    requestOrigin,
    applicationIdentity: null,
    applicationIdentityHeaderNames: configuredApplicationIdentityHeaderNames(securityConfig),
  };
}
