import { requestRecord } from "../utils/request-record.ts";
import { previewBranchIds } from "#veryfront/utils/preview-branch.ts";
import { decodeIdentityHeaderValue } from "#veryfront/utils/header-identity.ts";
import { parseProjectDomain } from "../utils/domain-parser.ts";
import { getBaseLogger } from "#veryfront/utils";
import {
  isConfigOptionalControlPlaneRunRequest,
  isControlPlaneRuntimeCapabilitiesRequest,
  isSignedControlPlaneDispatch,
} from "#veryfront/channels/control-plane.ts";
import { isProjectRunExecutionRoute } from "#veryfront/channels/control-plane-routes.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import {
  INGRESS_API_TOKEN_HEADER,
  INGRESS_PROJECT_TOKEN_HEADER,
  readIngressCredential,
} from "#veryfront/security/http/ingress-credentials.ts";
import { createHostedConfigRequestCancellation } from "#veryfront/config/request-cancellation.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { prepareDeclarativeConfigContext } from "#veryfront/config/declarative-evaluator.ts";
import type { VirtualConfigSourceContext } from "#veryfront/cache/keys.ts";
import type {
  RuntimeAdapter,
  SourceSnapshotFreshnessOptions,
} from "#veryfront/platform/adapters/base.ts";
import type { RouteRegistry } from "#veryfront/routing/registry/index.ts";
import type { SecurityConfig } from "#veryfront/types";
import { deriveSecurityContext } from "#veryfront/security/http/config.ts";
import { getDerivedCspOrigins } from "#veryfront/security/http/derived-csp-cache.ts";
import { resolveStyleContentVersion } from "#veryfront/html/styles-builder/content-version.ts";
import { isExtendedFSAdapter } from "#veryfront/platform/adapters/index.ts";
import type { ResolvedContentContext } from "#veryfront/platform/adapters/fs/veryfront/types.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { createRequestContext } from "../context/request-context.ts";
import type { HandlerContext } from "../handlers/types.ts";
import { isProxyTrusted } from "../utils/proxy-trust.ts";
import {
  getClassificationRequestHost,
  getEffectiveRequestHost,
  getEffectiveRequestOrigin,
} from "../utils/request-host.ts";
import { resolveAdapter } from "./adapter-factory.ts";
import { resolveEnvironment } from "./environment-resolution.ts";
import { buildHandlerContext } from "./handler-context-builder.ts";
import { parseProxyEnvironment } from "./proxy-environment.ts";
import { extractRequestHeaders, resolveProject } from "./project-resolution.ts";
import { installedProjectDomain, type InstalledProjectHttpBinding } from "./installed-project.ts";
import { shouldSkipEnrichedContext } from "./request-utils.ts";
import { seedPreviewDocumentSourceSnapshot } from "../handlers/request/source-snapshot-freshness.ts";
import {
  type ProjectTraceConfigResult,
  resolveProjectTraceConfig,
} from "../project-env/telemetry-config.ts";

const logger = getBaseLogger("SERVER").component("project-runtime-context");

type ProxyTrustVerifier = (req: Request) => Promise<boolean>;

export interface PrepareProjectRequestInput {
  req: Request;
  url: URL;
  isProxyMode: boolean;
  defaultEnvironment?: "preview" | "production";
  trustProxy?: ProxyTrustVerifier;
  installedProject?: InstalledProjectHttpBinding;
}

type ProjectRequestHeaders = ReturnType<typeof extractRequestHeaders>;
type ProjectRequestContext = ReturnType<typeof createRequestContext>;
type ProjectIdentityResolution = Awaited<ReturnType<typeof resolveProject>>;
type ProjectAdapterResolution = Awaited<ReturnType<typeof resolveAdapter>>;
type ProjectEnvironmentResolution = ReturnType<typeof resolveEnvironment>;
type SourceIntegrationPolicy = ReturnType<typeof normalizeSourceIntegrationPolicy>;

type ProjectEnvVarCacheLike = {
  get(scope: {
    environmentId: string;
    token: string;
    projectToken?: string;
    projectSlug: string;
    projectId?: string;
  }): Promise<Record<string, string>>;
};

type RuntimeContextProfiler = <T>(operation: () => Promise<T>) => Promise<T>;

export interface PreparedProjectRequest {
  url: URL;
  headers: ProjectRequestHeaders;
  requestContext: ProjectRequestContext;
  proxyTrust: {
    proxyTrusted: boolean | undefined;
    forwardedHeadersTrusted: boolean;
    identityHeadersTrusted: boolean;
  };
  loggerFacts: RequestContextFacts;
  trackingFacts: RequestTrackingFacts;
  proxyGuard?: ProxyGuardResult;
}

export interface ResolveProjectIdentityInput {
  installedProject?: InstalledProjectHttpBinding;
  operation?: string;
  req: Request;
  url: URL;
  headers: ProjectRequestHeaders;
  requestContext: ProjectRequestContext;
  config: VeryfrontConfig | undefined;
  defaultProjectSlug: string | undefined;
  defaultProjectId: string | undefined;
  defaultReleaseId: string | undefined;
  wsSlugOverride: string | undefined;
  proxyTrust: {
    proxyTrusted: boolean | undefined;
  };
}

export interface ResolveProjectRuntimeContextInput {
  installedProject?: InstalledProjectHttpBinding;
  req: Request;
  url: URL;
  projectDir: string;
  adapter: RuntimeAdapter;
  config: VeryfrontConfig | undefined;
  projectIdentity: ProjectIdentityResolution;
  headers: ProjectRequestHeaders;
  requestContext: ProjectRequestContext;
  isProxyMode: boolean;
  /** Host-owned capability for dedicated single-project runtime execution. */
  allowHostProjectCodeExecution?: boolean;
  /** Project the operator pinned this runtime to, fixed when the server starts. */
  dedicatedProjectId?: string;
  /** Operator opt-in for shared account agents on an unpinned runtime, fixed when the server starts. */
  sharedAccountAgents?: boolean;
  proxyTrust: {
    proxyTrusted: boolean | undefined;
  };
  securityConfig: SecurityConfig | null;
  debug: boolean | undefined;
  routeRegistry: RouteRegistry;
  moduleServerUrl: string | undefined;
  environmentId?: string;
  defaultEnvironment?: "preview" | "production";
  skipEnrichedContext?: boolean;
  envVarCache: ProjectEnvVarCacheLike;
  profileAdapter?: RuntimeContextProfiler;
  profileEnvVars?: RuntimeContextProfiler;
  onEnvironmentResolved?: (environment: ProjectEnvironmentResolution) => void;
  logDebug?: (message: string, extra?: Record<string, unknown>) => void;
}

export interface ProjectRuntimeContextResolution {
  adapter: ProjectAdapterResolution;
  environment: ProjectEnvironmentResolution;
  handlerContext: HandlerContext | undefined;
  rawEnvVars: Record<string, string>;
  /** Host-only export settings. Never forward collector credentials through HandlerContext. */
  projectTraceConfig: ProjectTraceConfigResult;
  sourceIntegrationPolicy: SourceIntegrationPolicy;
}

interface RequestContextFacts {
  domain: string;
  environment: string | undefined;
  projectSlug: string | undefined;
  projectId: string | undefined;
  releaseId: string | undefined;
  branchId: string | undefined;
  branchName: string | undefined;
  defaultBranchName: string | undefined;
  pathname: string;
}

interface RequestTrackingFacts {
  projectSlug: string | undefined;
  pathname: string;
  method: string;
  environment: string | undefined;
  releaseId: string | undefined;
}

interface ProxyGuardResult {
  detail: string;
  response: Response;
}

export async function prepareProjectRequest(
  input: PrepareProjectRequestInput,
): Promise<PreparedProjectRequest> {
  const { req, url, isProxyMode } = input;
  if (input.installedProject) {
    if (isProxyMode) throw new TypeError("Installed project identity cannot be used in proxy mode");
    const binding = input.installedProject;
    return requestRecord({
      url,
      headers: {
        projectId: binding.projectId,
        projectSlug: binding.projectSlug,
        releaseId: binding.releaseId,
        environmentId: binding.environmentId,
        environmentName: binding.environmentName,
        environment: "production",
        branchId: undefined,
        branchName: undefined,
        defaultBranchName: undefined,
        projectPath: undefined,
        contentSourceId: undefined,
        token: undefined,
      },
      requestContext: { slug: binding.projectSlug, branch: null, mode: "production", token: "" },
      proxyTrust: {
        proxyTrusted: false,
        forwardedHeadersTrusted: false,
        identityHeadersTrusted: false,
      },
      loggerFacts: {
        // Installed identity comes from host configuration, never request headers.
        environment: "production",
        domain: url.hostname,
        projectSlug: binding.projectSlug,
        projectId: binding.projectId,
        releaseId: binding.releaseId,
        branchId: undefined,
        branchName: undefined,
        defaultBranchName: undefined,
        pathname: url.pathname,
      },
      trackingFacts: {
        projectSlug: binding.projectSlug,
        pathname: url.pathname,
        method: req.method,
        environment: "production",
        releaseId: binding.releaseId,
      },
    });
  }
  const proxyTrusted = isProxyMode ? await (input.trustProxy ?? isProxyTrusted)(req) : undefined;
  // Local development and evaluation can supply project metadata directly.
  // A standalone production listener keeps its configured runtime settings.
  const standaloneProduction = !isProxyMode && input.defaultEnvironment === "production";
  const identityHeadersTrusted = isProxyMode ? proxyTrusted === true : !standaloneProduction;
  const forwardedHeadersTrusted = proxyTrusted ??
    (getHostEnv("VERYFRONT_TRUST_FORWARDED_HEADERS") === "1");
  const headers = extractRequestHeaders(
    req,
    url,
    proxyTrusted,
    identityHeadersTrusted,
    !standaloneProduction,
  );
  const requestContext = createRequestContext(req, {
    proxyTrusted: forwardedHeadersTrusted,
    allowHostTokenFallback: !isProxyMode,
  });
  if (standaloneProduction) {
    requestContext.mode = "production";
    requestContext.branch = null;
    requestContext.slug = headers.projectSlug ?? "";
  }

  const hostHeader = getEffectiveRequestHost(req, url, forwardedHeadersTrusted);
  const parsedHost = parseProjectDomain(
    getClassificationRequestHost(req, url, forwardedHeadersTrusted),
  );
  const previewIds = requestContext.mode === "preview" ? previewBranchIds(parsedHost) : undefined;
  const { environmentAddress } = parsedHost;
  if (previewIds && proxyTrusted && headers.projectId === previewIds.projectId) {
    const binding = decodeIdentityHeaderValue(req.headers.get("x-branch-preview"));
    const prefix = previewIds.branchId + ":";
    requestContext.branch = binding?.startsWith(prefix) ? binding.slice(prefix.length) : null;
  }
  const domain = hostHeader.replace(/:\d+$/, "");

  return requestRecord({
    url,
    headers,
    requestContext,
    proxyTrust: { proxyTrusted, forwardedHeadersTrusted, identityHeadersTrusted },
    loggerFacts: {
      domain,
      // Standalone defaults can change during runtime resolution.
      environment: isProxyMode && identityHeadersTrusted
        ? parseProxyEnvironment(headers.environment ?? null) ?? requestContext.mode
        : undefined,
      projectSlug: headers.projectSlug,
      projectId: headers.projectId,
      releaseId: headers.releaseId,
      branchId: headers.branchId,
      branchName: headers.branchName,
      defaultBranchName: headers.defaultBranchName,
      pathname: url.pathname,
    },
    trackingFacts: {
      projectSlug: headers.projectSlug,
      pathname: url.pathname,
      method: req.method,
      environment: headers.environment,
      releaseId: headers.releaseId,
    },
    proxyGuard: createProxyGuard(
      req,
      isProxyMode,
      headers,
      proxyTrusted,
      identityHeadersTrusted,
      !!previewIds && (headers.projectId !== previewIds.projectId || !requestContext.branch),
      environmentAddress !== undefined &&
        (environmentAddress === null ||
          headers.projectId !== environmentAddress.projectId ||
          headers.environmentId !== environmentAddress.environmentId),
    ),
  });
}

export async function resolveProjectIdentity(
  input: ResolveProjectIdentityInput,
): Promise<ProjectIdentityResolution> {
  if (input.operation && input.operation !== "identity") {
    throw new Error(`Unsupported project runtime context operation: ${input.operation}`);
  }

  if (input.installedProject) {
    const binding = input.installedProject;
    return requestRecord({
      projectId: binding.projectId,
      projectSlug: binding.projectSlug,
      releaseId: binding.releaseId,
      environmentName: binding.environmentName,
      proxyEnv: "production",
      parsedDomain: installedProjectDomain(binding),
    });
  }

  return await resolveProject(input.req, input.url, input.headers, {
    config: input.config,
    reqCtx: input.requestContext,
    defaultProjectSlug: input.defaultProjectSlug,
    defaultProjectId: input.defaultProjectId,
    defaultReleaseId: input.defaultReleaseId,
    wsSlugOverride: input.wsSlugOverride,
    proxyTrusted: input.proxyTrust.proxyTrusted,
  });
}

export async function resolveProjectRuntimeContext(
  input: ResolveProjectRuntimeContextInput,
): Promise<ProjectRuntimeContextResolution> {
  const projectRes = input.projectIdentity;
  const reqCtx = input.requestContext;
  const profileAdapter = input.profileAdapter ?? ((operation) => operation());
  const profileEnvVars = input.profileEnvVars ?? ((operation) => operation());

  // Only the environment read needs this token, so the request context leaves it out.
  const projectToken = readIngressCredential(input.req, INGRESS_PROJECT_TOKEN_HEADER);

  type HostedConfigLoad = {
    readonly sourceContext: VirtualConfigSourceContext;
    readonly preparedContext: Awaited<ReturnType<typeof prepareDeclarativeConfigContext>>;
    readonly environment: Record<string, string>;
  };
  let hostedConfigLoadPromise: Promise<HostedConfigLoad> | undefined;
  const prepareHostedConfigContext = (isLocalProject: boolean): Promise<HostedConfigLoad> => {
    hostedConfigLoadPromise ??= (async () => {
      const productionMode = projectRes.proxyEnv === "production";
      const environmentName = productionMode ? projectRes.environmentName ?? "release" : "preview";
      const sourceContext: VirtualConfigSourceContext = productionMode
        ? {
          productionMode: true,
          releaseId: projectRes.releaseId ?? null,
          environmentName: projectRes.environmentName,
        }
        : {
          productionMode: false,
          branch: reqCtx.branch ?? projectRes.parsedDomain.branch ?? "main",
        };

      const environmentId = input.environmentId ?? input.headers.environmentId;
      const mayLoadEnvironment = !isLocalProject &&
        (!productionMode || projectRes.environmentName !== undefined);
      const environment = mayLoadEnvironment && environmentId && reqCtx.token &&
          projectRes.projectSlug
        ? await profileEnvVars(() =>
          input.envVarCache.get({
            environmentId,
            token: reqCtx.token!,
            ...(projectToken && { projectToken }),
            projectSlug: projectRes.projectSlug!,
            projectId: projectRes.projectId,
          })
        )
        : {};

      return requestRecord({
        sourceContext,
        preparedContext: await prepareDeclarativeConfigContext({
          environmentName,
          environment,
        }),
        environment,
      });
    })();
    return hostedConfigLoadPromise;
  };

  const adapterRes: ProjectAdapterResolution = input.installedProject
    ? {
      projectDir: input.projectDir,
      adapter: input.adapter,
      config: input.config,
      configOutcome: "inherited",
      isLocalProject: false,
    }
    : await profileAdapter(() =>
      resolveAdapter({
        req: input.req,
        projectDir: input.projectDir,
        adapter: input.adapter,
        config: input.config,
        projectSlug: projectRes.projectSlug,
        projectId: projectRes.projectId,
        proxyToken: reqCtx.token,
        releaseId: projectRes.releaseId,
        proxyEnv: projectRes.proxyEnv,
        branch: reqCtx.branch,
        environmentName: projectRes.environmentName,
        parsedDomain: projectRes.parsedDomain,
        pathname: input.url.pathname,
        isProxyMode: input.isProxyMode,
        allowHostProjectCodeExecution: input.allowHostProjectCodeExecution === true,
        proxyTrusted: input.proxyTrust.proxyTrusted,
        ...(input.isProxyMode ? { prepareHostedConfigContext } : {}),
      })
    );

  const trustProxyHeaders = input.proxyTrust.proxyTrusted ??
    getHostEnv("VERYFRONT_TRUST_FORWARDED_HEADERS") === "1";
  // Classification only: the environment is derived from the normalized host.
  const host = getClassificationRequestHost(
    input.req,
    input.url,
    trustProxyHeaders,
  );
  const requestOrigin = getEffectiveRequestOrigin(input.req, input.url, trustProxyHeaders);
  const envRes = resolveEnvironment({
    proxyEnv: projectRes.proxyEnv,
    reqCtxMode: reqCtx.mode,
    releaseId: projectRes.releaseId,
    projectSlug: projectRes.projectSlug,
    projectId: projectRes.projectId,
    environmentName: projectRes.environmentName,
    host,
    isLocalProject: adapterRes.isLocalProject,
    isProxyMode: input.isProxyMode,
    pathname: input.url.pathname,
    defaultEnvironment: input.defaultEnvironment,
  });
  input.onEnvironmentResolved?.(envRes);

  if (envRes.errorResponse) {
    return requestRecord({
      adapter: adapterRes,
      environment: envRes,
      handlerContext: undefined,
      rawEnvVars: {},
      projectTraceConfig: { status: "disabled" },
      sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
    });
  }

  // The process-wide SecurityConfigLoader is valid only for a standalone
  // project. A shared proxy loads one authenticated, source-qualified config
  // snapshot per request above; derive security from that exact snapshot so a
  // tenant cannot inherit another tenant's auth/CORS/CSRF/CSP state. Keep the
  // deliberately config-less control-plane path config-less: those endpoints
  // authenticate their signed operation envelope and do not expose an
  // application/browser surface.
  // Origins the project's own source references, so a project that never wrote
  // a `security.csp` still loads its own images, video and fonts. Only passive
  // directives are derived; see security/http/derived-csp-origins.ts for why
  // script-src is not.
  //
  // Runs inside runWithContext, not after it. MultiProjectFSAdapter resolves
  // the tenant from AsyncLocalStorage, and outside that context it either
  // throws -- swallowed by getAllSourceFiles into an empty list that would then
  // be cached forever -- or falls back to a default adapter, which would derive
  // one project's origins from another's source.
  //
  // Derived for config-less projects too. Those are the ones this exists for:
  // a project with no veryfront.config.* is exactly the project that never
  // declared a policy, and gating on config would leave it on the bare floor.
  //
  // Excluded on the deferred path. Those control-plane endpoints authenticate a
  // signed operation envelope, expose no browser surface, and deliberately read
  // no outer source -- deriving there would both serve nothing and break that
  // guarantee.
  const derivedCsp = input.isProxyMode && projectRes.projectSlug && reqCtx.token &&
      adapterRes.configOutcome !== "deferred"
    ? await deriveProjectCspOrigins({
      signal: input.req.signal,
      singleUseCredential: isProjectRunExecutionRoute(input.req.method, input.url.pathname),
      adapter: adapterRes.adapter,
      projectSlug: projectRes.projectSlug,
      projectId: projectRes.projectId,
      token: reqCtx.token,
      releaseId: envRes.releaseId,
      // Same precedence as the hosted config source context above. If the two
      // disagree, derivation reads a different branch than the one that
      // produced the config, and the origins describe content other than the
      // page being served.
      branch: reqCtx.branch ?? projectRes.parsedDomain?.branch,
      environmentName: projectRes.environmentName,
    })
    : undefined;

  function resolveRequestSecurity(): ReturnType<typeof deriveSecurityContext> | undefined {
    if (input.isProxyMode && adapterRes.config !== undefined) {
      return deriveSecurityContext(adapterRes.config, {
        productionDefaults: envRes.resolvedEnvironment === "production",
        derivedCsp,
      });
    }
    // A hosted project with no config file still gets its own security context
    // rather than the process-wide one. Deferred control-plane requests keep
    // their deliberately config-less shape.
    if (
      input.isProxyMode && projectRes.projectSlug && adapterRes.configOutcome === "hosted-absent"
    ) {
      return deriveSecurityContext(undefined, {
        productionDefaults: envRes.resolvedEnvironment === "production",
        derivedCsp,
      });
    }
    return undefined;
  }
  const requestSecurity = resolveRequestSecurity();

  // Falling back here substitutes the process-wide security config for the
  // project's, which serves a 200 whose CSP is the platform floor rather than
  // the project's policy. The response looks correct, so nothing downstream
  // can notice. Record it where the substitution happens, with the branch that
  // produced the absent config, so an intermittent config-resolution failure
  // is legible from logs instead of only from diffing served headers.
  //
  // `deferred` is excluded: those control-plane endpoints authenticate a
  // signed operation envelope and expose no browser surface, so a config-less
  // security context is their intended shape, not a degradation.
  if (
    input.isProxyMode && requestSecurity === undefined &&
    adapterRes.configOutcome !== "deferred"
  ) {
    logger.warn("No project config for this request; serving platform-default security headers", {
      projectSlug: projectRes.projectSlug,
      projectId: projectRes.projectId,
      configOutcome: adapterRes.configOutcome,
      releaseId: envRes.releaseId ?? null,
      branch: reqCtx.branch ?? null,
      environmentName: projectRes.environmentName ?? null,
      resolvedEnvironment: envRes.resolvedEnvironment ?? null,
      pathname: input.url.pathname,
    });
  }

  const handlerContext = buildHandlerContext({
    projectDir: adapterRes.projectDir,
    adapter: adapterRes.adapter,
    securityConfig: requestSecurity?.securityConfig ?? input.securityConfig,
    requestOrigin,
    debug: input.debug,
    config: adapterRes.config,
    parsedDomain: projectRes.parsedDomain,
    projectSlug: projectRes.projectSlug,
    projectId: projectRes.projectId,
    releaseId: envRes.releaseId,
    branchId: input.headers.branchId,
    branchName: input.headers.branchName,
    defaultBranchName: input.headers.defaultBranchName,
    proxyToken: reqCtx.token,
    environmentName: projectRes.environmentName,
    resolvedEnvironment: envRes.resolvedEnvironment ?? "preview",
    requestContext: reqCtx,
    routeRegistry: input.routeRegistry,
    isLocalProject: adapterRes.isLocalProject,
    allowHostProjectCodeExecution: input.allowHostProjectCodeExecution,
    dedicatedProjectId: input.dedicatedProjectId,
    sharedAccountAgents: input.sharedAccountAgents,
    isProxyMode: input.isProxyMode,
    moduleServerUrl: input.moduleServerUrl,
    environmentId: input.environmentId ?? input.headers.environmentId,
    skipEnrichedContext: input.skipEnrichedContext ?? shouldSkipEnrichedContext(input.url.pathname),
    // Handlers that load config themselves reuse this request's identity
    // instead of deriving their own.
    ...(input.isProxyMode
      ? {
        prepareHostedConfigContext: () => prepareHostedConfigContext(adapterRes.isLocalProject),
      }
      : {}),
  });

  if (adapterRes.previewDocumentSourceSnapshot !== undefined) {
    seedPreviewDocumentSourceSnapshot(
      handlerContext,
      adapterRes.previewDocumentSourceSnapshot,
    );
  }

  let rawEnvVars: Record<string, string> = hostedConfigLoadPromise
    ? (await hostedConfigLoadPromise).environment
    : {};
  const environmentId = input.environmentId ?? input.headers.environmentId;
  if (
    !hostedConfigLoadPromise &&
    // Exact-source handlers authenticate and select their own environment before loading secrets.
    !isControlPlaneRuntimeCapabilitiesRequest(input.req.method, input.url.pathname) &&
    !(input.isProxyMode &&
      isConfigOptionalControlPlaneRunRequest(input.req.method, input.url.pathname)) &&
    !adapterRes.isLocalProject &&
    environmentId &&
    reqCtx.token &&
    projectRes.projectSlug
  ) {
    const projectSlug = projectRes.projectSlug;
    rawEnvVars = await profileEnvVars(() =>
      input.envVarCache.get({
        environmentId,
        token: reqCtx.token,
        ...(projectToken && { projectToken }),
        projectSlug,
        projectId: projectRes.projectId,
      })
    );

    input.logDebug?.("[runtime-handler] Project env vars fetched", {
      projectSlug,
      environmentId,
      count: Object.keys(rawEnvVars).length,
    });
  }

  const sourceIntegrationPolicy = normalizeSourceIntegrationPolicy(
    adapterRes.config?.integrations,
  );
  let projectTraceConfig: ProjectTraceConfigResult = { status: "disabled" };
  if (adapterRes.configOutcome === "deferred") {
    projectTraceConfig = { status: "deferred" };
  } else if (!adapterRes.isLocalProject && reqCtx.token) {
    projectTraceConfig = await resolveProjectTraceConfig(
      { projectId: projectRes.projectId ?? "", environmentId: environmentId ?? "" },
      adapterRes.config?.extensions ?? [],
      rawEnvVars,
    );
  }

  return requestRecord({
    adapter: adapterRes,
    environment: envRes,
    handlerContext,
    rawEnvVars,
    projectTraceConfig,
    sourceIntegrationPolicy,
  });
}

function createProxyGuard(
  req: Request,
  isProxyMode: boolean,
  headers: ProjectRequestHeaders,
  proxyTrusted: boolean | undefined,
  identityHeadersTrusted: boolean,
  invalidPreview: boolean,
  invalidEnvironmentAddress: boolean,
): ProxyGuardResult | undefined {
  if (!isProxyMode) return undefined;

  const token = readIngressCredential(req, INGRESS_API_TOKEN_HEADER);
  const hasUntrustedIdentityHeaders = !identityHeadersTrusted &&
    (
      req.headers.has("x-project-id") ||
      req.headers.has("x-environment-id") ||
      req.headers.has("x-environment-name") ||
      req.headers.has("x-branch-id") ||
      req.headers.has("x-branch-name") ||
      req.headers.has("x-default-branch-name")
    );
  const hasIncompleteEnvironmentIdentity = identityHeadersTrusted &&
    Boolean(headers.environmentId) !== Boolean(headers.environmentName);
  const hasIncompleteBranchIdentity = identityHeadersTrusted &&
    Boolean(headers.branchId) !== Boolean(headers.branchName);
  const hasConflictingBranchIdentity = identityHeadersTrusted &&
    Boolean(headers.defaultBranchName) &&
    (Boolean(headers.branchId) || Boolean(headers.branchName));
  let body: { error: string; detail: string } | undefined;
  if (hasUntrustedIdentityHeaders) {
    body = {
      error: "Untrusted identity context",
      detail:
        "project, environment, and branch identity headers require an operator-authenticated proxy boundary",
    };
  } else if (!headers.projectSlug) {
    body = {
      error: "Missing project context",
      detail: "x-project-slug header is required in proxy mode",
    };
  } else if (
    !token &&
    // This exact host-owned endpoint verifies its signed envelope before any
    // project configuration is loaded. A capability probe has no user token.
    !(isControlPlaneRuntimeCapabilitiesRequest(req.method, new URL(req.url).pathname) &&
      isSignedControlPlaneDispatch(req))
  ) {
    body = {
      error: "Missing authentication context",
      detail: "x-token header is required in proxy mode",
    };
  } else if (hasIncompleteEnvironmentIdentity) {
    body = {
      error: "Incomplete environment identity",
      detail: "x-environment-id and x-environment-name must be supplied together",
    };
  } else if (invalidPreview) {
    body = {
      error: "Invalid preview identity",
      detail: "Preview host and branch binding must match",
    };
  } else if (invalidEnvironmentAddress) {
    body = {
      error: "Invalid environment identity",
      detail: "Environment address and environment identity must match",
    };
  } else if (hasIncompleteBranchIdentity || hasConflictingBranchIdentity) {
    body = {
      error: "Invalid branch identity",
      detail:
        "x-branch-id and x-branch-name must be supplied together and cannot be combined with x-default-branch-name",
    };
  } else if (!proxyTrusted) {
    body = {
      error: "Untrusted proxy context",
      detail: "proxy mode requires an operator-trusted upstream proxy",
    };
  }

  if (!body) return undefined;

  return {
    detail: body.detail,
    response: new Response(JSON.stringify(body), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    }),
  };
}

/**
 * Derive a project's passive CSP origins inside its own adapter context.
 *
 * The source read and the snapshot identity are both taken under
 * `runWithContext`, because the multi-project adapter selects the tenant from
 * AsyncLocalStorage and silently yields nothing -- or the wrong project --
 * without it.
 */
/**
 * Derive a project's CSP origins from the source its release pins.
 *
 * Exported because this seam had no test at all: the extractor was covered and
 * the header merge was covered, but nothing exercised the part that actually
 * reads an adapter -- which is where it was broken in production for every
 * hosted project while both neighbours stayed green.
 */
export async function deriveProjectCspOrigins(args: {
  signal?: AbortSignal;
  adapter: RuntimeAdapter;
  projectSlug: string;
  projectId: string | undefined;
  token: string;
  releaseId: string | undefined;
  branch: string | null | undefined;
  environmentName: string | undefined;
  /** See `ProjectContextOptions.singleUseCredential`. */
  singleUseCredential?: boolean;
}): Promise<SecurityConfig["derivedCsp"]> {
  // Each early return below is indistinguishable, from the served header, from
  // a project that references no external origins. Naming which one fired is
  // the difference between diagnosing this from logs and needing a live probe.
  if (!isExtendedFSAdapter(args.adapter.fs) || !args.adapter.fs.runWithContext) {
    logger.warn("CSP derivation skipped: adapter cannot run in a tenant context", {
      projectSlug: args.projectSlug,
    });
    return undefined;
  }
  const fs = args.adapter.fs;

  const run = async (): Promise<SecurityConfig["derivedCsp"]> => {
    // Read through the same door the config load uses. `getAllSourceFiles`
    // needs a content context, and `ensureSourceSnapshotFresh` is what
    // establishes one -- it awaits `ensureInitialized` before deciding whether
    // a refresh is due. Without it the adapter answers with an empty list and,
    // because its warmup is itself gated on being initialized, never fills in
    // afterwards. That is not a cold cache that warms a moment later; it never
    // warms, which is why hosted production projects derived nothing on every
    // request while preview, whose adapter was already initialized by then,
    // looked correct.
    await fs.ensureSourceSnapshotFresh?.("csp-derivation");

    const underlying = typeof fs.getUnderlyingAdapter === "function"
      ? fs.getUnderlyingAdapter() as {
        getAllSourceFiles?: (
          options?: { waitForWarmup?: boolean },
        ) => Promise<Array<{ path: string; content?: string }>>;
        getContentContext?: () => ResolvedContentContext | null;
        getSourceSnapshotVersion?: () => number | Promise<number | undefined>;
        ensureSourceSnapshotFresh?: (
          reason?: string,
          options?: SourceSnapshotFreshnessOptions,
        ) => Promise<void>;
      }
      : undefined;
    if (!underlying || typeof underlying.getAllSourceFiles !== "function") {
      logger.warn("CSP derivation skipped: adapter exposes no source listing", {
        projectSlug: args.projectSlug,
        hasUnderlying: Boolean(underlying),
      });
      return undefined;
    }

    // The wrapper may delegate without exposing the hook, so ask the adapter
    // that actually owns the file list too.
    await underlying.ensureSourceSnapshotFresh?.("csp-derivation");

    // Branch and environment content versions are stable while the content
    // under them changes, so the adapter's snapshot generation is what actually
    // moves when a preview is pushed to. Without it a preview would serve a
    // derivation from before the push until the entry is evicted.
    // Awaited: the multi-project wrapper's version of this is async, and
    // template-stringifying the promise put the literal "[object Promise]" in
    // every key, collapsing all snapshots to one value.
    const snapshot = typeof underlying.getSourceSnapshotVersion === "function"
      ? await underlying.getSourceSnapshotVersion()
      : 0;
    const contentVersion = `${
      resolveStyleContentVersion(underlying.getContentContext?.() ?? null, {
        releaseId: args.releaseId,
        branch: args.branch,
        environmentName: args.environmentName,
      })
    }@${snapshot}`;

    return await getDerivedCspOrigins({
      projectScope: args.projectSlug,
      contentVersion,
      // Nothing else populates the file list for a release-backed context, so
      // this read must wait for the fetch rather than answer empty forever.
      loadSourceFiles: () => underlying.getAllSourceFiles!({ waitForWarmup: true }),
    });
  };

  try {
    return await fs.runWithContext(
      args.projectSlug,
      args.token,
      run as () => Promise<unknown>,
      args.projectId,
      {
        initializationSignal: args.signal,
        productionMode: Boolean(args.releaseId),
        releaseId: args.releaseId ?? null,
        branch: args.branch ?? null,
        environmentName: args.environmentName ?? null,
        ...(args.singleUseCredential ? { singleUseCredential: true } : {}),
      },
    ) as SecurityConfig["derivedCsp"];
  } catch (error) {
    // A disconnected request has no next phase. Falling through would start
    // a second metadata lookup after the manager discarded the failed adapter.
    if (args.signal?.aborted) {
      logger.debug("CSP derivation stopped after disconnect", {
        projectSlug: args.projectSlug,
        releaseId: args.releaseId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw createHostedConfigRequestCancellation();
    }

    // Never fail a response over a CSP nicety, but do not swallow it either.
    logger.warn("CSP derivation failed", {
      projectSlug: args.projectSlug,
      releaseId: args.releaseId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
