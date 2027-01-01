/** Default provider bootstrap (schema / auth / telemetry / bash) for the cloud agent service. */
import type { AgentServiceSandboxToolsOptions } from "#veryfront/sandbox/agent-service-tools.ts";
import type { RemoteMCPToolSourceConfig, RemoteToolSource } from "#veryfront/tool";
import { register, tryResolve } from "#veryfront/extensions/contracts.ts";
import { MISSING_EXTENSION_ERROR } from "#veryfront/extensions/errors.ts";
import {
  importFirstPartyExtensionModule,
  isMissingFirstPartyExtensionModule,
} from "#veryfront/extensions/first-party-import.ts";
import type { AuthProvider } from "#veryfront/extensions/auth/index.ts";
import type { SchemaValidator } from "#veryfront/extensions/schema/index.ts";
import {
  type NodeTelemetryProvider,
  NodeTelemetryProviderName,
} from "#veryfront/extensions/observability/index.ts";
import {
  type SandboxShellToolsProvider,
  SandboxShellToolsProviderName,
} from "#veryfront/extensions/sandbox/index.ts";
import { getRuntimeAgentSourceContextSchema } from "../runtime/agent-invocation-contract.ts";
import { resolveVeryfrontDocsOrigin } from "./docs-origin.ts";
import {
  type HostedRuntimeSourceIdentity,
  snapshotHostedRuntimeSourceIdentity,
} from "./runtime-source-binding.ts";
import type { CreateNodeAgentServiceRuntimeInfrastructureOptions } from "../service/node-runtime-infrastructure.ts";
import { isGlobalTracerProviderInstalled } from "#veryfront/observability/tracing/api-shim.ts";
import { resolveNodeAgentServiceTelemetryConfig } from "../service/node-telemetry.ts";
import type { RunAgentServiceMainOptions } from "../service/bootstrap.ts";
import { snapshotOwnDeploymentArtifactOption } from "../service/deployment-artifact.ts";
import type { AgentServiceMcpServerConfig } from "../service/mcp-server-config.ts";
import type { ProjectAgentRuntimeAgentSource } from "../project/agent-runtime.ts";
import { snapshotBroadToolLoading, snapshotScopedStartupTools } from "./scoped-startup-tools.ts";
import type { HostedHostToolPolicy } from "./chat-runtime-tool-assembly.ts";
import type { HostedProjectDefinitionBootstrapPolicy } from "./project-definition-bootstrap.ts";
import {
  type AgentServicePathOption,
  resolveEnvironment,
  resolveServiceName,
} from "./cloud-agent-paths.ts";

type SandboxShellToolsExtensionModule = {
  createBashSandboxShellToolsProvider: AgentServiceSandboxToolsOptions["createBashTool"];
};

type AuthJwtExtensionModule = {
  createAuthProvider: (options?: Record<string, unknown>) => AuthProvider;
};

type SchemaZodExtensionModule = {
  createZodAdapter: () => SchemaValidator;
};

type NodeTracingAPI = CreateNodeAgentServiceRuntimeInfrastructureOptions["nodeTracingAPI"];

type HostedTelemetryProvider = NodeTelemetryProvider & {
  loadTracingAPI?: () => Promise<NodeTracingAPI>;
};

type OpenTelemetryExtensionModule = {
  OpenTelemetryNodeTelemetryProvider: new () => HostedTelemetryProvider;
};

/**
 * Resolved options produced by `resolveNodeVeryfrontCloudAgentServiceOptions`.
 * `createBashTool` and `serviceName` are guaranteed to be set.
 */
export type ResolvedNodeVeryfrontCloudAgentServiceOptions = {
  serviceName: string;
  nodeTracingAPI?: NodeTracingAPI;
  agentId?: string;
  baseDir?: AgentServicePathOption;
  projectDir?: string;
  entrypointUrl?: AgentServicePathOption;
  runtimeSource?: HostedRuntimeSourceIdentity;
  deploymentArtifact?: string | null;
  agentSource?: ProjectAgentRuntimeAgentSource;
  mcpServers?: readonly AgentServiceMcpServerConfig[];
  forwardedConfigNamespace?: string;
  hostToolPolicy?: HostedHostToolPolicy;
  projectDefinitionBootstrap?: HostedProjectDefinitionBootstrapPolicy;
  hostedModelCallCapture?: boolean;
  createRemoteToolSource?: (config: RemoteMCPToolSourceConfig) => RemoteToolSource;
  createBashTool: AgentServiceSandboxToolsOptions["createBashTool"];
  env?: CreateNodeAgentServiceRuntimeInfrastructureOptions["env"];
  processTarget?:
    & NonNullable<CreateNodeAgentServiceRuntimeInfrastructureOptions["processTarget"]>
    & NonNullable<RunAgentServiceMainOptions["processTarget"]>
    & {
      env?: CreateNodeAgentServiceRuntimeInfrastructureOptions["env"];
      exit?: (code: number) => never | void;
    };
  drainTimeoutMs?: number;
  hardShutdownTimeoutMs?: number;
  signals?: readonly NodeJS.Signals[];
};

/** Minimum shape required by the bootstrap resolver. serviceName is optional here — it is resolved and guaranteed in the output. */
type BootstrapInput =
  & Omit<
    ResolvedNodeVeryfrontCloudAgentServiceOptions,
    "createBashTool" | "serviceName" | "nodeTracingAPI"
  >
  & {
    createBashTool?: AgentServiceSandboxToolsOptions["createBashTool"];
    serviceName?: string;
  };

async function loadDefaultCreateBashTool(): Promise<
  AgentServiceSandboxToolsOptions["createBashTool"]
> {
  const provider = tryResolve<SandboxShellToolsProvider>(SandboxShellToolsProviderName);
  if (provider) return provider;

  try {
    const { createBashSandboxShellToolsProvider } = await importFirstPartyExtensionModule<
      SandboxShellToolsExtensionModule
    >(
      "ext-sandbox-shell-tools",
      "@veryfront/ext-sandbox-shell-tools",
    );
    return createBashSandboxShellToolsProvider;
  } catch (error) {
    throw MISSING_EXTENSION_ERROR.create({
      message:
        'Missing extension for contract "SandboxShellToolsProvider". Install @veryfront/ext-sandbox-shell-tools or pass createBashTool explicitly.',
      detail:
        `Veryfront cloud agent sandbox shell tools require a SandboxShellToolsProvider implementation: ${
          error instanceof Error ? error.message : String(error)
        }`,
    });
  }
}

/** Ensures a SchemaValidator is registered, falling back to the built-in Zod adapter. */
export async function ensureDefaultSchemaValidator(): Promise<void> {
  if (tryResolve<SchemaValidator>("SchemaValidator")) return;
  const { createZodAdapter } = await importFirstPartyExtensionModule<
    SchemaZodExtensionModule
  >(
    "ext-schema-zod",
    "@veryfront/ext-schema-zod",
  );
  if (tryResolve<SchemaValidator>("SchemaValidator")) return;
  const validator = createZodAdapter();
  if (!tryResolve<SchemaValidator>("SchemaValidator")) {
    register<SchemaValidator>("SchemaValidator", validator);
  }
}

async function ensureDefaultAuthProvider(): Promise<void> {
  if (tryResolve<AuthProvider>("AuthProvider")) return;
  const { createAuthProvider } = await importFirstPartyExtensionModule<AuthJwtExtensionModule>(
    "ext-auth-jwt",
    "@veryfront/ext-auth-jwt",
  );
  register<AuthProvider>("AuthProvider", createAuthProvider({}));
}

async function ensureDefaultNodeTelemetryProvider(
  env: CreateNodeAgentServiceRuntimeInfrastructureOptions["env"],
  defaultServiceName: string,
): Promise<NodeTracingAPI> {
  let provider = tryResolve<HostedTelemetryProvider>(NodeTelemetryProviderName);
  if (!provider) {
    const extension = await importOpenTelemetryExtension();
    if (!extension) return;
    provider = new extension.OpenTelemetryNodeTelemetryProvider();
    register<NodeTelemetryProvider>(NodeTelemetryProviderName, provider);
  }
  const telemetry = resolveNodeAgentServiceTelemetryConfig({ env, defaultServiceName });
  if (telemetry.tracesEnabled && !isGlobalTracerProviderInstalled()) {
    return await provider.loadTracingAPI?.();
  }
}

async function importOpenTelemetryExtension() {
  try {
    return await importFirstPartyExtensionModule<OpenTelemetryExtensionModule>(
      "ext-observability-opentelemetry",
      "@veryfront/ext-observability-opentelemetry",
    );
  } catch (error) {
    if (!isMissingOpenTelemetryNodeTelemetryProviderError(error)) {
      throw error;
    }
    return null;
  }
}

/** @internal Classify only absence of the optional OpenTelemetry extension itself. */
export function isMissingOpenTelemetryNodeTelemetryProviderError(error: unknown): boolean {
  return isMissingFirstPartyExtensionModule(error, [
    "extensions/ext-observability-opentelemetry/src/index",
    "@veryfront/ext-observability-opentelemetry",
  ]);
}

/** Validates and snapshots an explicit runtime source identity, rejecting branch sources. */
export function resolveHostedRuntimeSourceIdentity(
  input: HostedRuntimeSourceIdentity | undefined,
): HostedRuntimeSourceIdentity | undefined {
  if (input === undefined) return undefined;

  const source = getRuntimeAgentSourceContextSchema().parse(input);
  if (source.type === "branch") {
    throw new Error(
      "Agent service runtimeSource must identify an immutable release or environment source.",
    );
  }

  return snapshotHostedRuntimeSourceIdentity(source);
}

/**
 * Resolves all agent service options, registering default extensions (schema, auth,
 * telemetry, bash) if not already present. Returns options with `createBashTool`
 * and `serviceName` guaranteed.
 */
export async function resolveNodeVeryfrontCloudAgentServiceOptions(
  options: BootstrapInput,
): Promise<ResolvedNodeVeryfrontCloudAgentServiceOptions> {
  const policy = options.hostToolPolicy;
  const optionalEagerToolsByScope = snapshotScopedStartupTools(policy);
  const broadToolLoading = snapshotBroadToolLoading(policy);
  const hostToolPolicy = policy && (optionalEagerToolsByScope || broadToolLoading)
    ? {
      allow: policy.allow,
      ...(optionalEagerToolsByScope && { optionalEagerToolsByScope }),
      ...(broadToolLoading && { broadToolLoading }),
    }
    : policy;
  const deploymentArtifact = snapshotOwnDeploymentArtifactOption(options);
  const environment = resolveEnvironment(options);
  // Hosted agent instructions render this origin; fail at startup on a bad value.
  resolveVeryfrontDocsOrigin();

  await ensureDefaultSchemaValidator();
  await ensureDefaultAuthProvider();
  const serviceName = resolveServiceName({
    serviceName: options.serviceName,
    baseDir: options.baseDir,
    entrypointUrl: options.entrypointUrl,
    projectDir: options.projectDir,
    env: environment,
    processTarget: options.processTarget,
  });
  const nodeTracingAPI = await ensureDefaultNodeTelemetryProvider(environment, serviceName);

  return {
    serviceName,
    nodeTracingAPI,
    agentId: options.agentId,
    baseDir: options.baseDir,
    projectDir: options.projectDir,
    entrypointUrl: options.entrypointUrl,
    runtimeSource: resolveHostedRuntimeSourceIdentity(options.runtimeSource),
    deploymentArtifact,
    agentSource: options.agentSource,
    mcpServers: options.mcpServers,
    forwardedConfigNamespace: options.forwardedConfigNamespace,
    hostToolPolicy,
    projectDefinitionBootstrap: options.projectDefinitionBootstrap,
    hostedModelCallCapture: options.hostedModelCallCapture,
    createRemoteToolSource: options.createRemoteToolSource,
    createBashTool: options.createBashTool ?? await loadDefaultCreateBashTool(),
    env: options.env,
    processTarget: options.processTarget,
    drainTimeoutMs: options.drainTimeoutMs,
    hardShutdownTimeoutMs: options.hardShutdownTimeoutMs,
    signals: options.signals,
  };
}
