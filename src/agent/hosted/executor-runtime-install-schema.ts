import { getRuntimeConfigurationReferenceSchema } from "../runtime/runtime-configuration-reference.ts";
import type { InferSchema, Schema, SchemaValidator } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { getRuntimeAgentEntrypointSchema } from "#veryfront/agent/runtime/agent-invocation-contract.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { getExecutorBindingSchema } from "../executor/protocol.ts";
import {
  getHostedExecutorOwnerSchema,
  getHostedExecutorSourceSchema,
} from "#veryfront/agent/hosted/executor-session-schema.ts";
import { getExecutorRuntimeGrantDataSchema } from "#veryfront/agent/hosted/executor-runtime-prepare-schema.ts";
import { getExecutorPersistenceCapabilityIdsSchema } from "#veryfront/agent/hosted/executor-persistence-schema.ts";
import { getExecutorDiscoveryIdSchema } from "#veryfront/agent/hosted/executor-discovery-schema.ts";
import {
  EXECUTOR_TOOL_LIMITS,
  getExecutorToolIdSchema,
  getExecutorToolLimitsSchema,
} from "#veryfront/agent/hosted/executor-tool-schema.ts";

export const EXECUTOR_PROJECT_TOOL_SOURCE_ID = "project";

function artifactShape(v: SchemaValidator) {
  return {
    version: v.literal(1),
    owner: getHostedExecutorOwnerSchema(),
    source: getHostedExecutorSourceSchema(),
    root: v.literal("project"),
  };
}

/** Image-builder-owned metadata outside the project payload. No caller-selected paths. */
export const getExecutorArtifactManifestSchema = defineSchema((v) =>
  v.object(artifactShape(v)).strict()
);

/** HTTP-only authority for a project artifact and one trusted environment configuration. */
export const getExecutorHttpInstallSchema = defineSchema((v) =>
  v.object({
    ...artifactShape(v),
    mode: v.literal("http"),
    binding: getExecutorBindingSchema(),
    environmentId: getExecutorDiscoveryIdSchema(),
    configurationId: getExecutorDiscoveryIdSchema(),
  }).strict().refine(
    (input) => input.owner.scopeKind === "project",
    "HTTP requires project ownership",
  )
);

export type ExecutorHttpInstall = InferSchema<ReturnType<typeof getExecutorHttpInstallSchema>>;

export const getExecutorRuntimeInstallSchema = defineSchema((v) =>
  v.object({
    ...artifactShape(v),
    binding: getExecutorBindingSchema(),
    grant: getExecutorRuntimeGrantDataSchema(),
    /** Trusted source selection, immutable for this installation. */
    agentEntrypoint: getRuntimeAgentEntrypointSchema().optional(),
    /** Trusted ownership metadata for selected host tools, independent of source listings. */
    platformToolSourceIds: v.array(getExecutorToolIdSchema()).max(128).optional(),
    platformHostTools: v.array(
      v.object({
        sourceId: getExecutorToolIdSchema(),
        toolName: getExecutorToolIdSchema(),
      }).strict(),
    ).max(4096).optional(),
    hostToolAliases: v.array(
      v.object({
        sourceId: getExecutorToolIdSchema(),
        toolName: getExecutorToolIdSchema(),
        ownerAgentId: getExecutorDiscoveryIdSchema(),
        shortName: getExecutorToolIdSchema(),
      }).strict(),
    ).max(4096).optional(),
    capabilities: v.object({
      persistence: getExecutorPersistenceCapabilityIdsSchema(),
      projectSteering: getExecutorDiscoveryIdSchema().optional(),
      conversationUserText: getExecutorDiscoveryIdSchema().optional(),
    }).strict(),
  }).strict().refine(
    ({ grant, capabilities, hostToolAliases, platformToolSourceIds, platformHostTools }) => {
      if (platformToolSourceIds?.some((id) => !grant.remoteToolSourceIds.includes(id))) {
        return false;
      }
      if (
        platformHostTools?.some((entry) =>
          !grant.hostToolFacadeIds.includes(entry.sourceId) ||
          !grant.allowedToolNames.includes(entry.toolName)
        )
      ) return false;
      const aliases = new Set<string>();
      for (const alias of hostToolAliases ?? []) {
        const key = JSON.stringify([alias.sourceId, alias.toolName]);
        if (
          aliases.has(key) || alias.ownerAgentId !== grant.agentId ||
          !grant.hostToolFacadeIds.includes(alias.sourceId) ||
          !grant.allowedToolNames.includes(alias.toolName)
        ) return false;
        aliases.add(key);
      }
      const execution = grant.execution;
      if (
        (execution.projectId !== null ||
          grant.requiredCapabilities?.includes("project-steering")) &&
        !capabilities.projectSteering
      ) return false;
      if (
        grant.requiredCapabilities?.includes("conversation-user-text") &&
        !capabilities.conversationUserText
      ) return false;
      if (execution.kind === "canonical") {
        if (
          !capabilities.persistence.publishParentRunEvents ||
          !capabilities.persistence.toolExposureCheckpoint
        ) return false;
        if (
          execution.providerReplay === "required" &&
          !capabilities.persistence.providerReplayCheckpoint
        ) return false;
      }
      return new Set(grant.models.map((model) => model.id)).size === grant.models.length &&
        grant.models.some((model) => model.id === grant.defaultModelId);
    },
    "Missing or ambiguous executor installation authority",
  )
);

/** Explicit signed-run authority; neither HTTP nor agent/tool grants imply this profile. */
export const getExecutorProjectRunInstallSchema = defineSchema((v) =>
  v.object({
    ...artifactShape(v),
    mode: v.literal("project-runs"),
    binding: getExecutorBindingSchema(),
    runId: v.string().min(1).max(256),
    canonicalRunId: v.string().uuid(),
    attemptId: v.string().uuid(),
    // A strict legacy executor rejects these host operations before requesting context.
    hostEvents: v.literal(true).optional(),
    hostTaskAdmission: v.literal(true).optional(),
    // Opaque stop capabilities allow acknowledgements without a polling expiry.
    hostStopExpiresAt: v.number().int().refine(Number.isSafeInteger).nullable().optional(),
    requestSha256: v.string().regex(/^[a-f0-9]{64}$/),
    kind: v.enum(["task", "workflow", "tool"] as const),
    target: v.string().min(1).max(512),
    runtimeConfiguration: getRuntimeConfigurationReferenceSchema(),
  }).strict().refine(
    (input) =>
      input.owner.scopeKind === "project" && input.source.type === "release" &&
      input.runtimeConfiguration.projectId === input.owner.projectId &&
      input.runtimeConfiguration.releaseId === input.source.releaseId &&
      (!input.hostTaskAdmission || (input.kind === "task" && input.hostEvents === true)) &&
      input.target.startsWith(`${input.kind}:`) && input.target.length > input.kind.length + 1,
    "Invalid captured project run authority",
  )
);
export type ExecutorProjectRunInstall = InferSchema<
  ReturnType<typeof getExecutorProjectRunInstallSchema>
>;

/** Project-only installation. Host capabilities and private runtime state stay on the broker. */
export const getExecutorProjectToolInstallSchema = defineSchema((v) =>
  v.object({
    ...artifactShape(v),
    mode: v.literal("project-tools"),
    binding: getExecutorBindingSchema(),
    projectExecutionConfiguration: v.object({
      version: v.literal(1),
      reference: getRuntimeConfigurationReferenceSchema(),
    }).strict().optional(),
    agentEntrypoint: getRuntimeAgentEntrypointSchema().optional(),
    context: v.object({
      agentId: getExecutorDiscoveryIdSchema(),
      projectId: getExecutorDiscoveryIdSchema().nullable(),
      runId: getExecutorDiscoveryIdSchema(),
      userId: getExecutorDiscoveryIdSchema().optional(),
      projectSlug: getExecutorDiscoveryIdSchema().optional(),
      branch: getExecutorDiscoveryIdSchema().nullable().optional(),
    }).strict(),
    allowedToolNames: v.array(getExecutorToolIdSchema()).max(
      EXECUTOR_TOOL_LIMITS.maxToolsPerSource,
    ),
    maxCalls: v.number().int().min(1).max(4096),
    maxConcurrent: v.number().int().min(1).max(32),
    limits: getExecutorToolLimitsSchema().optional(),
  }).strict().refine(
    (input) =>
      (!input.projectExecutionConfiguration ||
        (input.owner.scopeKind === "project" && input.source.type === "release" &&
          input.projectExecutionConfiguration.reference.projectId === input.owner.projectId &&
          input.projectExecutionConfiguration.reference.releaseId === input.source.releaseId)) &&
      new Set(input.allowedToolNames).size === input.allowedToolNames.length &&
      (input.context.projectId !== null ||
        (input.owner.scopeKind === "global" && input.context.projectSlug === undefined &&
          input.context.branch == null)),
    "Invalid project tool grant or source context",
  )
);
export type ExecutorProjectToolInstall = InferSchema<
  ReturnType<typeof getExecutorProjectToolInstallSchema>
>;

export type ExecutorArtifactManifest = InferSchema<
  ReturnType<typeof getExecutorArtifactManifestSchema>
>;
export type ExecutorRuntimeInstall = InferSchema<
  ReturnType<typeof getExecutorRuntimeInstallSchema>
>;

/** Snapshot before parsing so installation never retains a caller's mutable objects. */
export function parseExecutorInstallation<T>(schema: Schema<T>, input: unknown): T {
  const snapshot = snapshotBoundedJsonValue(input);
  if (
    !snapshot.success ||
    new TextEncoder().encode(JSON.stringify(snapshot.value)).byteLength > 64 * 1024
  ) {
    throw new TypeError("Invalid executor installation");
  }
  const result = schema.safeParse(snapshot.value);
  if (!result.success) throw new TypeError("Invalid executor installation");
  return result.data;
}
