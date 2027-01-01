import { getRuntimeConfigurationReferenceSchema } from "./runtime-configuration-reference.ts";
import { isNormalizedAgentEntrypointPath } from "#veryfront/discovery/agent-entrypoint-path.ts";
import { snapshotHostedTaskInput } from "../hosted/task-input.ts";
import { encodePrivateText, PrivateTextEncoder } from "#veryfront/security/private-text.ts";
import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { defineSchema, lazySchema } from "#veryfront/schemas/index.ts";
import type { InferSchema, RefinementCtx } from "#veryfront/extensions/schema/index.ts";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-extensions.ts";
import { parseAgUiJsonBody, parseAgUiJsonRequestOrError } from "../ag-ui/request-shared.ts";
import { getRuntimeAgentMarkdownDefinitionSchema } from "./agent-definition.ts";
import { MAX_RUNTIME_INFERENCE_CREDENTIAL_BYTES } from "#veryfront/security/credential-limits.ts";
import { agentLogger } from "#veryfront/utils/logger/index.ts";
import { AGENT_DELEGATE_TOOL_PREFIX } from "./agent-delegation-names.ts";

ensureBuiltinSchemaValidator();

const MAX_TOOL_PARAMETERS_BYTES = 16_384;
const MAX_CONTEXT_ITEM_BYTES = 16_384;
const MAX_CONTEXT_TOTAL_BYTES = 65_536;
const MAX_AGENT_CONFIG_BYTES = 65_536;
const MAX_FORWARDED_PROPS_BYTES = 196_608;
const MAX_CREDENTIAL_BYTES = MAX_RUNTIME_INFERENCE_CREDENTIAL_BYTES;
const encoder = new PrivateTextEncoder();
const IntrinsicReflectApply = Reflect.apply;
const RegExpPrototypeTest = RegExp.prototype.test;
const INFERENCE_CREDENTIAL_PATTERN = /^[\x21-\x7e]+$/;
const parseDeadlineDate = Date.parse;
const replaceDeadlineOffset = String.prototype.replace;

/** API-issued absolute deadline; preserve explicit offsets as well as UTC. */
export const getRuntimeAgentDeadlineSchema = defineSchema((v) => {
  const utc = v.string().datetime();
  const validateUtc = utc.safeParse.bind(utc);
  return v.string().max(64).refine(
    (value) =>
      validateUtc(IntrinsicReflectApply(replaceDeadlineOffset, value, [/[+-]\d{2}:\d{2}$/, "Z"]))
        .success &&
      Number.isFinite(IntrinsicReflectApply(parseDeadlineDate, undefined, [value])),
    "Invalid runtime deadline",
  );
});

function isWithinJsonSizeLimit(value: unknown, maxBytes: number): boolean {
  try {
    return privateByteLength(encodePrivateText(privateJsonStringify(value), encoder)) <= maxBytes;
  } catch {
    return false;
  }
}

function isWithinUtf8SizeLimit(value: string, maxBytes: number): boolean {
  return privateByteLength(encodePrivateText(value, encoder)) <=
    maxBytes;
}

export const getRuntimeAgentRunIdSchema = defineSchema((v) =>
  v.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/)
);

/** Schema for runtime agent run ID.
 * @deprecated Use getRuntimeAgentRunIdSchema()
 */
export const RuntimeAgentRunIdSchema = lazySchema(getRuntimeAgentRunIdSchema);

export const getRuntimeAgentToolCallIdSchema = defineSchema((v) => v.string().min(1).max(128));

const getRuntimeAgentResumeToolCallIdSchema = defineSchema((v) => v.string().min(1).max(256));

/** Signed calls support depth 128 and 100,000 visited values, including array lengths. */
export const getRuntimeAgentResumeToolCallSchema = defineSchema((v) =>
  v.object({
    id: getRuntimeAgentResumeToolCallIdSchema(),
    name: v.string().min(1).max(128),
    input: v.record(v.string(), v.unknown()),
  }).strict().refine((value) => {
    try {
      privateJsonStringify(value);
      return true;
    } catch {
      return false;
    }
  }, { message: "resumeToolCall exceeds supported JSON structure (depth 128, 100000 values)" })
);

/** Schema for durable runtime task identity. */
export const getRuntimeAgentTaskIdSchema = defineSchema((v) =>
  v.string().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/)
);

/** Schema for runtime agent tool call ID.
 * @deprecated Use getRuntimeAgentToolCallIdSchema()
 */
export const RuntimeAgentToolCallIdSchema = lazySchema(getRuntimeAgentToolCallIdSchema);

export const getRuntimeAgentServiceIdSchema = defineSchema((v) =>
  v.string().min(1).max(128).regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/,
    "Agent service ids must start with an alphanumeric character and use a valid service-id format",
  )
);

/** Schema for runtime agent service ID.
 * @deprecated Use getRuntimeAgentServiceIdSchema()
 */
export const RuntimeAgentServiceIdSchema = lazySchema(getRuntimeAgentServiceIdSchema);

export const getRuntimeAgentIdSchema = defineSchema((v) => v.string().min(1).max(128));

/** Schema for runtime agent ID.
 * @deprecated Use getRuntimeAgentIdSchema()
 */
export const RuntimeAgentIdSchema = lazySchema(getRuntimeAgentIdSchema);

export const getRuntimeAgentToolNameSchema = defineSchema((v) =>
  v.string().min(1).max(128).regex(
    /^[a-zA-Z][a-zA-Z0-9._:-]*$/,
    "Tool names must start with a letter and use a valid client-tool format",
  )
);

/** Schema for runtime agent tool name.
 * @deprecated Use getRuntimeAgentToolNameSchema()
 */
export const RuntimeAgentToolNameSchema = lazySchema(getRuntimeAgentToolNameSchema);

const getRuntimeAgentToolJsonSchemaDocumentSchema = defineSchema((v) =>
  v.record(v.string(), v.unknown()).refine(
    (value) => isWithinJsonSizeLimit(value, MAX_TOOL_PARAMETERS_BYTES),
    { message: "Tool schema metadata must be less than 16 KB" },
  )
);

export const getRuntimeAgentToolSchema = defineSchema((v) =>
  v.object({
    name: getRuntimeAgentToolNameSchema(),
    description: v.string().max(1024).optional(),
    parameters: v.record(v.string(), v.unknown()).optional().refine(
      (value) => value === undefined || isWithinJsonSizeLimit(value, MAX_TOOL_PARAMETERS_BYTES),
      { message: "Tool parameters must be less than 16 KB" },
    ),
    inputSchema: getRuntimeAgentToolJsonSchemaDocumentSchema().optional(),
    outputSchema: getRuntimeAgentToolJsonSchemaDocumentSchema().optional(),
  })
);

/** Schema for runtime agent tool.
 * @deprecated Use getRuntimeAgentToolSchema()
 */
export const RuntimeAgentToolSchema = lazySchema(getRuntimeAgentToolSchema);

export const getRuntimeAgentContextItemSchema = defineSchema((v) =>
  v.discriminatedUnion("type", [
    v.object({
      type: v.literal("text"),
      title: v.string().max(256).optional(),
      text: v.string().max(MAX_CONTEXT_ITEM_BYTES),
    }),
    v.object({
      type: v.literal("json"),
      title: v.string().max(256).optional(),
      data: v.record(v.string(), v.unknown()).refine(
        (value) => isWithinJsonSizeLimit(value, MAX_CONTEXT_ITEM_BYTES),
        { message: "JSON context item must be less than 16 KB" },
      ),
    }),
    v.object({
      type: v.literal("resource"),
      title: v.string().max(256).optional(),
      uri: v.string().max(2048),
      mimeType: v.string().max(256).optional(),
      text: v.string().max(MAX_CONTEXT_ITEM_BYTES).optional(),
    }),
  ])
);

/** Schema for runtime agent context item.
 * @deprecated Use getRuntimeAgentContextItemSchema()
 */
export const RuntimeAgentContextItemSchema = lazySchema(getRuntimeAgentContextItemSchema);

export const getRuntimeAgentSourceContextSchema = defineSchema((v) =>
  v.discriminatedUnion("type", [
    v.object({
      type: v.literal("branch"),
      branch: v.string().min(1).max(255),
    }),
    v.object({
      type: v.literal("environment"),
      environmentName: v.string().min(1).max(255),
      releaseId: v.string().min(1).max(255),
    }),
    v.object({
      type: v.literal("release"),
      releaseId: v.string().min(1).max(255),
    }),
  ])
);

/** Schema for runtime agent source context.
 * @deprecated Use getRuntimeAgentSourceContextSchema()
 */
export const RuntimeAgentSourceContextSchema = lazySchema(getRuntimeAgentSourceContextSchema);

export const getRuntimeAgentTargetKindSchema = defineSchema((v) =>
  v.enum(["main_branch", "environment", "preview_branch"])
);

/** Schema for runtime agent target kind.
 * @deprecated Use getRuntimeAgentTargetKindSchema()
 */
export const RuntimeAgentTargetKindSchema = lazySchema(getRuntimeAgentTargetKindSchema);

export type RuntimeAgentTargetSelectionInput = {
  runtimeTargetKind?: InferSchema<ReturnType<typeof getRuntimeAgentTargetKindSchema>> | null;
  runtimeTargetEnvironmentId?: string | null;
  executionEnvironmentId?: string | null;
  sourceTargetEnvironmentId?: string | null;
  sourceTargetBranchId?: string | null;
  runtimeTargetBranchId?: string | null;
};

/** Validates runtime agent target selection. */
export function validateRuntimeAgentTargetSelection(
  input: RuntimeAgentTargetSelectionInput,
  ctx: RefinementCtx,
) {
  const kind = ownField(input, "runtimeTargetKind");
  const environmentId = ownField(input, "runtimeTargetEnvironmentId");
  const branchId = ownField(input, "runtimeTargetBranchId");
  if (!kind || kind === "main_branch") {
    if (environmentId || branchId) {
      ctx.addIssue({
        code: "custom",
        message: "main_branch target does not accept environment or branch identifiers",
        path: ["runtimeTargetKind"],
      });
    }
    return;
  }

  if (kind === "environment") {
    if (!environmentId || branchId) {
      ctx.addIssue({
        code: "custom",
        message:
          "environment target requires runtimeTargetEnvironmentId and no runtimeTargetBranchId",
        path: ["runtimeTargetKind"],
      });
    }
    return;
  }

  if (!branchId || environmentId) {
    ctx.addIssue({
      code: "custom",
      message:
        "preview_branch target requires runtimeTargetBranchId and no runtimeTargetEnvironmentId",
      path: ["runtimeTargetKind"],
    });
  }
}

/** Validate source identity independently of the process selected to execute it. */
export function validateRuntimeAgentSourceTargetBinding(
  input: RuntimeAgentTargetSelectionInput & { agentSource: RuntimeAgentSourceContext },
  ctx: RefinementCtx,
) {
  const kind = ownField(input, "runtimeTargetKind");
  const sourceEnvironmentId = ownField(input, "sourceTargetEnvironmentId");
  if (
    input.agentSource.type === "branch" && kind === "environment" &&
    ownField(input, "sourceTargetBranchId") === undefined
  ) {
    ctx.addIssue({
      code: "custom",
      message:
        "branch source requires an explicit source branch identifier on an environment target",
      path: ["sourceTargetBranchId"],
    });
  }
  if (input.agentSource.type === "environment") {
    const environmentId = sourceEnvironmentId === undefined && kind === "environment"
      ? ownField(input, "runtimeTargetEnvironmentId")
      : sourceEnvironmentId;
    if (!environmentId) {
      ctx.addIssue({
        code: "custom",
        message: "environment source requires its source environment identifier",
        path: ["agentSource", "type"],
      });
    }
  }
}

export const getRuntimeAgentProjectContextSchema = defineSchema((v) =>
  v.object({
    projectId: v.string().uuid(),
    projectSlug: v.string().min(1).max(255),
    runtimeTargetKind: getRuntimeAgentTargetKindSchema().nullable().optional(),
    runtimeTargetEnvironmentId: v.string().uuid().nullable().optional(),
    executionEnvironmentId: v.string().uuid().optional(),
    sourceTargetEnvironmentId: v.string().uuid().nullable().optional(),
    sourceTargetBranchId: v.string().uuid().nullable().optional(),
    runtimeTargetBranchId: v.string().uuid().nullable().optional(),
    runtimeTargetBranchName: v.string().min(1).max(255).optional(),
    runtimeTargetEnvironmentName: v.string().min(1).max(255).optional(),
  }).superRefine(validateRuntimeAgentTargetSelection)
);

/** Schema for runtime agent project context.
 * @deprecated Use getRuntimeAgentProjectContextSchema()
 */
export const RuntimeAgentProjectContextSchema = lazySchema(getRuntimeAgentProjectContextSchema);

export const getRuntimeAgentValidatedClaimsSchema = defineSchema((v) =>
  v.object({
    subject: v.string().min(1).max(256),
    projectId: v.string().uuid().optional(),
    projectSlug: v.string().min(1).max(255).optional(),
    scopes: v.array(v.string().min(1).max(128)).max(50).default([]),
  })
);

/** Schema for runtime agent validated claims.
 * @deprecated Use getRuntimeAgentValidatedClaimsSchema()
 */
export const RuntimeAgentValidatedClaimsSchema = lazySchema(getRuntimeAgentValidatedClaimsSchema);

export const getRuntimeAgentRunContextSchema = defineSchema((v) =>
  v.object({
    agentServiceId: getRuntimeAgentServiceIdSchema(),
    agentId: getRuntimeAgentIdSchema(),
    conversationId: v.string().uuid(),
    runId: getRuntimeAgentRunIdSchema(),
    messageId: v.string().uuid(),
    inputAnchorMessageId: v.string().uuid(),
    // Canonical admission state, carried inside the signed invocation.
    eventCursor: v.object({
      canonicalRunId: v.string().uuid(),
      latestEventId: v.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      latestExternalEventSequence: v.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    }).strict().optional(),
    requestedByUserId: v.string().uuid().nullable(),
    effectiveDeadlineAt: getRuntimeAgentDeadlineSchema().optional(),
    project: getRuntimeAgentProjectContextSchema(),
    parentConversationId: v.string().uuid().nullable().optional(),
    parentRunId: getRuntimeAgentRunIdSchema().nullable().optional(),
    spawnedFromMessageId: v.string().uuid().nullable().optional(),
    spawnedFromToolCallId: getRuntimeAgentToolCallIdSchema().nullable().optional(),
    validatedClaims: getRuntimeAgentValidatedClaimsSchema().optional(),
  }).superRefine((input, ctx) => {
    const parentRunId = ownField(input, "parentRunId");
    const validatedClaims = ownField(input, "validatedClaims");
    const claimedProjectId = validatedClaims && ownField(validatedClaims, "projectId");
    const claimedProjectSlug = validatedClaims && ownField(validatedClaims, "projectSlug");
    if (
      input.requestedByUserId === null && (
        !ownField(input, "eventCursor") || validatedClaims || parentRunId
      )
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "A run without a requester requires canonical admission and cannot carry personal claims or a parent",
        path: ["requestedByUserId"],
      });
    }

    if (parentRunId && parentRunId === input.runId) {
      ctx.addIssue({
        code: "custom",
        message: "parentRunId cannot match runId",
        path: ["parentRunId"],
      });
    }

    if (!parentRunId && ownField(input, "spawnedFromMessageId")) {
      ctx.addIssue({
        code: "custom",
        message: "spawnedFromMessageId requires parentRunId",
        path: ["spawnedFromMessageId"],
      });
    }

    if (!parentRunId && ownField(input, "spawnedFromToolCallId")) {
      ctx.addIssue({
        code: "custom",
        message: "spawnedFromToolCallId requires parentRunId",
        path: ["spawnedFromToolCallId"],
      });
    }

    if (claimedProjectId && claimedProjectId !== input.project.projectId) {
      ctx.addIssue({
        code: "custom",
        message: "validatedClaims.projectId must match project.projectId",
        path: ["validatedClaims", "projectId"],
      });
    }

    if (claimedProjectSlug && claimedProjectSlug !== input.project.projectSlug) {
      ctx.addIssue({
        code: "custom",
        message: "validatedClaims.projectSlug must match project.projectSlug",
        path: ["validatedClaims", "projectSlug"],
      });
    }
  })
);

/** Schema for runtime agent run context.
 * @deprecated Use getRuntimeAgentRunContextSchema()
 */
export const RuntimeAgentRunContextSchema = lazySchema(getRuntimeAgentRunContextSchema);

export const getRuntimeAgentCredentialsSchema = defineSchema((v) => {
  const credential = () => v.string().min(1).max(MAX_CREDENTIAL_BYTES);
  const inferenceCredential = () =>
    credential().refine(
      (value) =>
        IntrinsicReflectApply(RegExpPrototypeTest, INFERENCE_CREDENTIAL_PATTERN, [
          value,
        ]) as boolean,
      { message: "Credential must be a non-empty visible ASCII string" },
    ).refine(
      (value) => isWithinUtf8SizeLimit(value, MAX_CREDENTIAL_BYTES),
      { message: "Credential must not exceed 16 KB" },
    );

  return v.object({
    // Preserve the legacy character-count contract for authToken; the byte
    // refinement and transport-safe character set are intentionally limited to
    // the new inference credential.
    authToken: credential(),
    sourceAuthToken: inferenceCredential().optional(),
    inferenceAuthToken: inferenceCredential().optional(),
  }).strict();
});

/**
 * Runtime overrides forwarded in `forwardedProps.runtimeOverrides`. Hosted
 * preparation re-exports this as `getHostedChatRuntimeOverridesSchema`.
 */
export const getRuntimeAgentRuntimeOverridesSchema = defineSchema((v) =>
  v.object({
    allowedTools: v.array(v.string().min(1)).max(100).optional(),
    thinking: v.union([v.literal(false), v.number().int().positive()]).optional(),
    maxSteps: v.number().int().positive().optional(),
    maxOutputTokens: v.number().int().positive().optional(),
    filterStreamedPII: v.literal(true).optional(),
  }).strip()
);

/** Exact release-relative agent source selected by the signed control-plane invocation. */
export const getRuntimeAgentEntrypointSchema = defineSchema((v) =>
  v.object({
    path: v.string().min(1).max(1000).refine(isNormalizedAgentEntrypointPath, {
      message: "Expected a normalized agent source file",
    }),
  }).strict()
);

export const getRuntimeAgentRunInvocationSchema = defineSchema((v) =>
  v.object({
    run: getRuntimeAgentRunContextSchema(),
    sourceProject: getRuntimeAgentProjectContextSchema().optional(),
    runtimeConfiguration: getRuntimeConfigurationReferenceSchema().optional(),
    agentEntrypoint: getRuntimeAgentEntrypointSchema().optional(),
    taskId: getRuntimeAgentTaskIdSchema().optional(),
    taskInput: v.unknown().optional().refine((value) => {
      if (value === undefined) return true;
      try {
        snapshotHostedTaskInput(value);
        return true;
      } catch {
        return false;
      }
    }, { message: "Invalid bounded task input" }),
    messages: v.array(v.unknown()).default([]),
    tools: v.array(getRuntimeAgentToolSchema()).max(50).default([]),
    context: v.array(getRuntimeAgentContextItemSchema()).max(10).default([]).refine(
      (value) => isWithinJsonSizeLimit(value, MAX_CONTEXT_TOTAL_BYTES),
      { message: "context must be less than 64 KB total" },
    ),
    allowDelegation: v.boolean().optional(),
    agentSource: getRuntimeAgentSourceContextSchema(),
    agentConfig: getRuntimeAgentMarkdownDefinitionSchema().optional().refine(
      (value) => value === undefined || isWithinJsonSizeLimit(value, MAX_AGENT_CONFIG_BYTES),
      { message: "agentConfig must be less than 64 KB" },
    ),
    credentials: getRuntimeAgentCredentialsSchema().optional(),
    forwardedProps: v.record(v.string(), v.unknown()).optional().refine(
      (value) => value === undefined || isWithinJsonSizeLimit(value, MAX_FORWARDED_PROPS_BYTES),
      { message: "forwardedProps must be less than 192 KB" },
    ),
    serverResolvedProviderReplayCheckpoints: v.unknown().optional(),
    serverResolvedTrustedHostedHistoryMessageIds: v.array(v.string()).optional(),
    resumeToolCall: getRuntimeAgentResumeToolCallSchema().optional(),
  }).superRefine((input, ctx) => {
    // Optional fields are read as own properties: one the invocation leaves
    // out is undefined here too.
    const sourceProject = ownField(input, "sourceProject");
    if (
      input.run.requestedByUserId === null && (
        ownField(input, "allowDelegation") !== false ||
        (sourceProject && sourceProject.projectId !== input.run.project.projectId)
      )
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "A run without a requester requires its own project and explicit denial of delegation",
        path: ["run", "requestedByUserId"],
      });
    }
    const configuration = ownField(input, "runtimeConfiguration");
    if (configuration) {
      const source = sourceProject ?? input.run.project;
      if (
        configuration.projectId !== source.projectId ||
        configuration.environmentId !== source.runtimeTargetEnvironmentId ||
        source.runtimeTargetKind !== "environment" || input.agentSource.type === "branch" ||
        configuration.releaseId !== input.agentSource.releaseId
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Captured configuration does not match source scope",
          path: ["runtimeConfiguration"],
        });
      }
    }
    const agentConfig = ownField(input, "agentConfig");
    const credentials = ownField(input, "credentials");
    if (sourceProject) {
      const executionTarget = input.run.project;
      const executionTargetKind = ownField(executionTarget, "runtimeTargetKind");
      if (
        (executionTargetKind === "environment" &&
          !ownField(executionTarget, "runtimeTargetEnvironmentName")) ||
        (executionTargetKind !== "environment" &&
          !ownField(executionTarget, "runtimeTargetBranchName"))
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Shared execution requires the consuming project's runtime target name",
          path: ["run", "project"],
        });
      }
      if (input.agentSource.type === "branch") {
        ctx.addIssue({
          code: "custom",
          message: "Shared agent source requires an immutable release",
          path: ["agentSource"],
        });
      }
      if (!credentials || !ownField(credentials, "sourceAuthToken")) {
        ctx.addIssue({
          code: "custom",
          message: "Shared agent source requires a source credential",
          path: ["credentials", "sourceAuthToken"],
        });
      }
    }
    if (agentConfig && agentConfig.id !== input.run.agentId) {
      ctx.addIssue({
        code: "custom",
        message: "agentConfig.id must match run.agentId",
        path: ["agentConfig", "id"],
      });
    }
    // The shared definition schema accepts the closed selector, but an
    // invocation must carry it in the normalized deny-all wire shape produced
    // by parseRuntimeAgentRunInvocationValue (tools: [] plus generated
    // allowlists). A raw `tools: false` would skip those safeguards.
    if (agentConfig && ownField(agentConfig, "tools") === false) {
      ctx.addIssue({
        code: "custom",
        message: "agentConfig.tools: false must be parsed with parseRuntimeAgentRunInvocationValue",
        path: ["agentConfig", "tools"],
      });
    }

    validateRuntimeAgentSourceTargetBinding(
      {
        ...(sourceProject ?? input.run.project),
        agentSource: input.agentSource,
      },
      ctx,
    );
  })
);

// Capture the trusted ingress methods before project code can mutate the public
// compatibility facade or the materialized schema instance.
const trustedRuntimeAgentRunInvocationSchema = getRuntimeAgentRunInvocationSchema();
const TrustedRuntimeAgentRunInvocationParse = trustedRuntimeAgentRunInvocationSchema.parse;
const TrustedRuntimeAgentRunInvocationSafeParse = trustedRuntimeAgentRunInvocationSchema.safeParse;

const ObjectHasOwn = Object.hasOwn;
const ObjectKeys = Object.keys;
const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const ObjectDefineProperty = Object.defineProperty;
const ObjectCreate = Object.create;
const ObjectGetPrototypeOf = Object.getPrototypeOf;
const ObjectPrototype = Object.prototype;
const ArrayIsArray = Array.isArray;
const StringPrototypeStartsWith = String.prototype.startsWith;
const StringPrototypeCharCodeAt = String.prototype.charCodeAt;
const IntrinsicSet = Set;
const SetPrototypeHas = Set.prototype.has;
const SetPrototypeAdd = Set.prototype.add;
const IntrinsicMap = Map;
const MapPrototypeGet = Map.prototype.get;
const MapPrototypeSet = Map.prototype.set;
const MALFORMED = Symbol("malformed");

/**
 * Host and platform tool names a provider-native tool may never claim under
 * deny-all. Hosted preparation shares one `allowedTools` list between host and
 * provider tools, so a provider name that matches one of these would re-grant
 * the host capability (`invoke_agent` through legacy delegation, knowledge
 * search, a configured delegate, the skill loader, ...).
 *
 * `web_fetch` is reserved too: when the selected model has no native fetch
 * support, hosted preparation satisfies a granted `web_fetch` provider tool
 * with the framework's local host `web_fetch` fallback, which would make a
 * callable host tool available despite deny-all.
 */
const DENY_ALL_RESERVED_HOST_TOOL_NAMES: ReadonlySet<string> = new Set([
  "invoke_agent",
  "load_skill",
  "form_input",
  "tool_search",
  "search_knowledge",
  "web_fetch",
]);
const DENY_ALL_RESERVED_HOST_TOOL_PREFIXES: readonly string[] = [
  "veryfront__",
  AGENT_DELEGATE_TOOL_PREFIX,
];

/** Runtime override keys that supply remote tool sources; deny-all drops them. */
const DENY_ALL_DISCARDED_RUNTIME_OVERRIDE_KEYS: readonly string[] = [
  "integrationToolDefinitions",
  "serverResolvedIntegrationTools",
];

// Validators for values the deny-all mapping replaces or discards, captured
// before project code can mutate the materialized schema instances.
const trustedDenyAllAgentConfigSchema = getRuntimeAgentMarkdownDefinitionSchema();
const TrustedDenyAllAgentConfigSafeParse = trustedDenyAllAgentConfigSchema.safeParse;
const trustedDenyAllInjectedToolsSchema = defineSchema((v) =>
  v.array(getRuntimeAgentToolSchema()).max(50)
)();
const TrustedDenyAllInjectedToolsSafeParse = trustedDenyAllInjectedToolsSchema.safeParse;
const trustedDenyAllRuntimeOverridesSchema = getRuntimeAgentRuntimeOverridesSchema();
const TrustedDenyAllRuntimeOverridesSafeParse = trustedDenyAllRuntimeOverridesSchema.safeParse;

function trustedSafeParseSucceeds(
  parse: (value: unknown) => { success: boolean },
  schema: unknown,
  value: unknown,
): boolean {
  return IntrinsicReflectApply(parse, schema, [value]).success === true;
}

/** Records and arrays the deny-all mapping reads from or writes to. */
type OwnDataContainer = Record<string, unknown> | readonly unknown[];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !ArrayIsArray(value);
}

function readOwn(source: OwnDataContainer, key: string | number): unknown {
  if (!ObjectHasOwn(source, key)) return undefined;
  const descriptor = ObjectGetOwnPropertyDescriptor(source, key);
  return descriptor && ObjectHasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/**
 * Read a schema field as an own data property. A field the value leaves out
 * reads as undefined, whatever its prototypes define under that name.
 *
 * @internal
 */
export function ownField<T extends object, K extends keyof T & string>(
  source: T,
  key: K,
): T[K] | undefined {
  return readOwn(source as Record<string, unknown>, key) as T[K] | undefined;
}

/**
 * Define an own data property without invoking inherited setters. Used for
 * both record keys and generated array elements: plain `[]`/`{}` assignment
 * would run an `Object.prototype`/`Array.prototype` setter instead.
 */
function defineOwnData(target: OwnDataContainer, key: string | number, value: unknown): void {
  // A null-prototype descriptor: inherited `get`/`set` cannot leak into it.
  const descriptor = ObjectCreate(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.writable = true;
  descriptor.enumerable = true;
  descriptor.configurable = true;
  ObjectDefineProperty(target, key, descriptor);
}

function appendOwn<T>(target: T[], value: T): void {
  defineOwnData(target, target.length, value);
}

/** A record with no prototype: inherited properties can never be read from it. */
function createNullPrototypeRecord(): Record<string, unknown> {
  return ObjectCreate(null) as Record<string, unknown>;
}

/**
 * Copy own data properties without re-reading accessors (they are dropped).
 * The copy has a null prototype, so an omitted key cannot reappear through an
 * inherited `Object.prototype` getter when the schema reads known fields.
 */
function copyOwnDataRecord(
  source: Record<string, unknown>,
  omit: readonly string[] = [],
): Record<string, unknown> {
  const copy = createNullPrototypeRecord();
  const keys = ObjectKeys(source);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    let omitted = false;
    for (let omitIndex = 0; omitIndex < omit.length; omitIndex++) {
      if (omit[omitIndex] === key) omitted = true;
    }
    if (omitted) continue;
    const descriptor = ObjectGetOwnPropertyDescriptor(source, key);
    if (descriptor && ObjectHasOwn(descriptor, "value")) {
      defineOwnData(copy, key, descriptor.value);
    }
  }
  return copy;
}

/** Arrays and plain records; a copy rebuilds these and keeps every other value. */
function isOwnDataContainer(value: unknown): value is OwnDataContainer {
  if (value === null || typeof value !== "object") return false;
  if (ArrayIsArray(value)) return true;
  const prototype = ObjectGetPrototypeOf(value);
  return prototype === ObjectPrototype || prototype === null;
}

/** A container whose entries still have to be copied. */
interface PendingOwnDataCopy {
  source: OwnDataContainer;
  copy: OwnDataContainer;
  next: PendingOwnDataCopy | undefined;
}

/**
 * Copy a value into arrays and null-prototype records that hold own data
 * properties only. A field the source leaves out is absent from the copy, so
 * reading it never continues to `Object.prototype`.
 *
 * Accessors are dropped without being read. Shared and cyclic references keep
 * their shape, and nesting depth is not limited: the copy walks a work list
 * instead of recursing. Values that are neither arrays nor plain records are
 * kept as they are; JSON does not produce them.
 *
 * With `keepNullPrototypeRecords`, a record that already has no prototype is
 * kept without being copied again.
 */
function copyOwnDataValue(root: unknown, keepNullPrototypeRecords = false): unknown {
  if (!isOwnDataContainer(root)) return root;
  const copies = new IntrinsicMap<OwnDataContainer, OwnDataContainer>();
  let pending: PendingOwnDataCopy | undefined;

  function copyOf(value: unknown): unknown {
    if (!isOwnDataContainer(value)) return value;
    const array = ArrayIsArray(value);
    if (keepNullPrototypeRecords && !array && ObjectGetPrototypeOf(value) === null) return value;
    const existing = IntrinsicReflectApply(MapPrototypeGet, copies, [value]) as
      | OwnDataContainer
      | undefined;
    if (existing !== undefined) return existing;
    const copy: OwnDataContainer = array ? [] : createNullPrototypeRecord();
    IntrinsicReflectApply(MapPrototypeSet, copies, [value, copy]);
    const entry = ObjectCreate(null) as PendingOwnDataCopy;
    entry.source = value;
    entry.copy = copy;
    entry.next = pending;
    pending = entry;
    return copy;
  }

  const result = copyOf(root);
  while (pending !== undefined) {
    const { source, copy }: PendingOwnDataCopy = pending;
    pending = pending.next;
    if (ArrayIsArray(source)) {
      // Every index becomes an own element, so a hole cannot read as inherited.
      for (let index = 0; index < source.length; index++) {
        defineOwnData(copy, index, copyOf(readOwn(source, index)));
      }
      continue;
    }
    const keys = ObjectKeys(source);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!;
      const descriptor = ObjectGetOwnPropertyDescriptor(source, key);
      if (descriptor && ObjectHasOwn(descriptor, "value")) {
        // The record has no prototype, so assignment defines an own property.
        (copy as Record<string, unknown>)[key] = copyOf(descriptor.value);
      }
    }
  }
  return result;
}

/**
 * A string with the length, UTF-8 size and visible-ASCII outcome of `value`
 * that keeps none of its code units, so the credential checks reach the same
 * result for both. Each code unit maps to a fixed one of the same UTF-8 size.
 */
function credentialPlaceholder(value: string): string {
  let placeholder = "";
  for (let index = 0; index < value.length; index++) {
    const unit = IntrinsicReflectApply(StringPrototypeCharCodeAt, value, [index]) as number;
    if (unit >= 0x21 && unit <= 0x7e) placeholder += "x";
    else if (unit < 0x80) placeholder += " ";
    else if (unit < 0x800) placeholder += "\u00e9";
    else if (unit < 0xd800 || unit > 0xdfff) placeholder += "\u20ac";
    else {
      const next = unit <= 0xdbff && index + 1 < value.length
        ? IntrinsicReflectApply(StringPrototypeCharCodeAt, value, [index + 1]) as number
        : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        // A surrogate pair is one four-byte character.
        placeholder += "\ud83d\ude00";
        index++;
      } else {
        // A lone surrogate encodes as the three-byte replacement character.
        placeholder += "\ufffd";
      }
    }
  }
  return placeholder;
}

/**
 * Replace each credential string of a copied invocation with a placeholder and
 * return the replaced values by field name. The schema then validates the
 * placeholders, and no step of validation holds a credential value.
 */
function replaceCredentialValuesWithPlaceholders(
  input: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(input)) return undefined;
  const source = readOwn(input, "credentials");
  if (!isPlainRecord(source)) return undefined;
  // A new record, so a value that was kept rather than copied is never changed.
  const credentials = copyOwnDataRecord(source);
  defineOwnData(input, "credentials", credentials);
  const values = createNullPrototypeRecord();
  const keys = ObjectKeys(credentials);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const value = readOwn(credentials, key);
    if (typeof value !== "string") continue;
    defineOwnData(values, key, value);
    defineOwnData(credentials, key, credentialPlaceholder(value));
  }
  return values;
}

/**
 * Copy a value for validation. An object that is not a plain record is read
 * through its own data properties as well, so the result is always a new value.
 */
function copyInvocationInput(value: unknown): unknown {
  const copy = copyOwnDataValue(value);
  return copy === value && isPlainRecord(value) ? copyOwnDataRecord(value) : copy;
}

/**
 * Return a parsed invocation in null-prototype records, with the credential
 * values the schema validated as placeholders put back.
 */
function ownDataInvocation(
  parsed: unknown,
  credentialValues: Record<string, unknown> | undefined,
): unknown {
  const invocation = copyOwnDataValue(parsed, true);
  if (credentialValues === undefined || !isPlainRecord(invocation)) return invocation;
  const credentials = readOwn(invocation, "credentials");
  if (!isPlainRecord(credentials)) return invocation;
  const keys = ObjectKeys(credentials);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    if (ObjectHasOwn(credentialValues, key)) {
      defineOwnData(credentials, key, readOwn(credentialValues, key));
    }
  }
  return invocation;
}

function copyStringArray(entries: readonly string[]): string[] {
  const copy: string[] = [];
  for (let index = 0; index < entries.length; index++) appendOwn(copy, entries[index]!);
  return copy;
}

/** Read an own string array; a present value that is not one is MALFORMED. */
function readOwnStrictStringArray(
  source: Record<string, unknown>,
  key: string,
): string[] | undefined | typeof MALFORMED {
  if (!ObjectHasOwn(source, key)) return undefined;
  const value = readOwn(source, key);
  if (!ArrayIsArray(value)) return MALFORMED;
  const entries: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const entry = readOwn(value, index);
    if (typeof entry !== "string") return MALFORMED;
    appendOwn(entries, entry);
  }
  return entries;
}

function readOwnStringArray(source: Record<string, unknown>, key: string): string[] | undefined {
  const value = readOwn(source, key);
  if (!ArrayIsArray(value)) return undefined;
  const entries: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const entry = readOwn(value, index);
    if (typeof entry === "string") appendOwn(entries, entry);
  }
  return entries;
}

/** Build a membership set with captured intrinsics (constant-time lookups). */
function createStringSet(entries: readonly string[]): Set<string> {
  const set = new IntrinsicSet<string>();
  for (let index = 0; index < entries.length; index++) {
    IntrinsicReflectApply(SetPrototypeAdd, set, [entries[index]]);
  }
  return set;
}

function setHas(set: ReadonlySet<string>, candidate: string): boolean {
  return IntrinsicReflectApply(SetPrototypeHas, set, [candidate]) === true;
}

function setAdd(set: Set<string>, candidate: string): void {
  IntrinsicReflectApply(SetPrototypeAdd, set, [candidate]);
}

function isReservedHostToolName(toolName: string): boolean {
  if (setHas(DENY_ALL_RESERVED_HOST_TOOL_NAMES, toolName)) return true;
  for (let index = 0; index < DENY_ALL_RESERVED_HOST_TOOL_PREFIXES.length; index++) {
    if (
      IntrinsicReflectApply(StringPrototypeStartsWith, toolName, [
        DENY_ALL_RESERVED_HOST_TOOL_PREFIXES[index],
      ])
    ) {
      return true;
    }
  }
  return false;
}

type DenyAllNormalization = { value: unknown; denyAll: boolean };

/**
 * Map an authored deny-all (`agentConfig.tools: false`) to the runtime wire
 * shape: `tools: []` plus an explicit `runtimeOverrides.allowedTools` that
 * admits only the agent's own provider-native tools, narrowed by any caller
 * allowlist. This is the same mapping the control plane applies before
 * dispatch. The explicit allowlist stops hosted preparation from adding
 * runtime-essential tools (`load_skill`, `tool_search`, `invoke_agent`,
 * `form_input`), so a deny-all agent exposes no callable host tools.
 *
 * Caller-injected top-level `tools`, the agent's `mcpServers`, and forwarded
 * integration tool definitions are cleared: the agent-stream path keeps any
 * merged or remote tool whose name is in `toolAllowlist`, so such a tool named
 * like a provider tool would otherwise stay callable under deny-all.
 *
 * Fails closed: every value the mapping replaces or discards (the agent
 * config's `bootstrapTools`, `bootstrapSkill`, `skills`, the injected `tools`,
 * and the caller's runtime overrides) is validated first with the same schema
 * the invocation contract applies; an invalid value is left in place so the
 * invocation schema rejects it. The result is parsed with a deny-all schema
 * that also requires the generated `runtimeOverrides` to validate (at most 100
 * deduplicated names). Provider tool names that collide with host or platform
 * tool names are dropped from the allowlist with a warning, so they can never
 * re-grant the host tool.
 *
 * `bootstrapTools`, `optionalBootstrapTools`, and `bootstrapSkill` are dropped: these run through callable
 * tools (a startup skill is a synthetic `load_skill` call), which deny-all
 * forbids. Every other value passes through unchanged.
 */
function normalizeDenyAllRuntimeAgentInvocationValue(value: unknown): DenyAllNormalization {
  if (!isPlainRecord(value)) return { value, denyAll: false };
  const agentConfig = readOwn(value, "agentConfig");
  if (!isPlainRecord(agentConfig) || readOwn(agentConfig, "tools") !== false) {
    return { value, denyAll: false };
  }

  const normalized = copyOwnDataRecord(value);
  // Validate the authored config (with the deny-all selector expressed as the
  // equivalent empty selector) before any field is discarded. A config that
  // fails keeps `tools: false`, which the deny-all invocation schema rejects:
  // the agent-config schema strips unknown fields before its size refinement,
  // so relying on that refinement alone would not reliably fail closed.
  const validationAgentConfig = copyOwnDataRecord(agentConfig);
  defineOwnData(validationAgentConfig, "tools", []);
  if (
    !trustedSafeParseSucceeds(
      TrustedDenyAllAgentConfigSafeParse,
      trustedDenyAllAgentConfigSchema,
      validationAgentConfig,
    ) || !isWithinJsonSizeLimit(validationAgentConfig, MAX_AGENT_CONFIG_BYTES)
  ) {
    defineOwnData(normalized, "agentConfig", copyOwnDataRecord(agentConfig));
    return { value: normalized, denyAll: true };
  }
  // Deny-all forbids the skill loader, so no skill is selectable either; an
  // empty selection keeps ingress paths that preserve skill runtime tools
  // under a non-empty allowlist from re-adding them.
  const normalizedAgentConfig = copyOwnDataRecord(agentConfig, [
    "bootstrapTools",
    "optionalBootstrapTools",
    "bootstrapSkill",
  ]);
  defineOwnData(normalizedAgentConfig, "tools", []);
  defineOwnData(normalizedAgentConfig, "skills", []);
  // Remote tool sources are callable tools too. An explicit empty server list
  // stops MCP and inherited first-party sources from materializing a tool
  // whose name collides with an allowlisted provider-native tool.
  defineOwnData(normalizedAgentConfig, "mcpServers", []);
  // The tool-result context appends the framework `get_tool_result` reader
  // after the allowlists apply, which would re-grant a callable host tool.
  defineOwnData(normalizedAgentConfig, "toolResultContext", false);
  // Deferred loading synthesizes a callable `tool_search` host tool for any
  // deferred provider tool after the allowlists apply; force eager loading.
  defineOwnData(normalizedAgentConfig, "toolLoading", "eager");
  defineOwnData(normalized, "agentConfig", normalizedAgentConfig);

  // Deny-all exposes no caller-injected tools either. A malformed value is
  // left in place for the invocation schema to reject.
  if (!hasValidDenyAllInjectedTools(value)) return { value: normalized, denyAll: true };
  defineOwnData(normalized, "tools", []);

  const forwardedProps = readOwn(value, "forwardedProps");
  if (
    forwardedProps !== undefined &&
    (!isPlainRecord(forwardedProps) ||
      !isWithinJsonSizeLimit(forwardedProps, MAX_FORWARDED_PROPS_BYTES))
  ) {
    // Leave malformed or oversized caller data for the invocation schema to
    // reject; the size cap applies before any field is discarded or replaced.
    return { value: normalized, denyAll: true };
  }
  const forwardedRecord = forwardedProps === undefined
    ? createNullPrototypeRecord()
    : copyOwnDataRecord(forwardedProps);
  defineOwnData(normalized, "forwardedProps", forwardedRecord);
  const runtimeOverrides = readOwn(forwardedRecord, "runtimeOverrides");
  if (runtimeOverrides !== undefined && !isPlainRecord(runtimeOverrides)) {
    // A non-record override fails the deny-all override validation below.
    return { value: normalized, denyAll: true };
  }
  // Forwarded integration tools are remote tool sources as well; deny-all
  // drops them so none can claim an allowlisted provider-native name.
  const runtimeOverridesRecord = runtimeOverrides === undefined
    ? createNullPrototypeRecord()
    : copyOwnDataRecord(runtimeOverrides, DENY_ALL_DISCARDED_RUNTIME_OVERRIDE_KEYS);
  defineOwnData(forwardedRecord, "runtimeOverrides", runtimeOverridesRecord);
  // A present but malformed caller restriction is left in place so the
  // deny-all schema rejects it; it never reads as "no restriction". The
  // caller's `allowedTools` must satisfy the shared override contract (at
  // most 100 non-empty names) before it is intersected and overwritten.
  if (
    !trustedSafeParseSucceeds(
      TrustedDenyAllRuntimeOverridesSafeParse,
      trustedDenyAllRuntimeOverridesSchema,
      runtimeOverridesRecord,
    )
  ) {
    return { value: normalized, denyAll: true };
  }
  const callerAllowedTools = readOwnStrictStringArray(runtimeOverridesRecord, "allowedTools");
  const callerToolAllowlist = readOwnStrictStringArray(runtimeOverridesRecord, "toolAllowlist");
  if (callerAllowedTools === MALFORMED || callerToolAllowlist === MALFORMED) {
    return { value: normalized, denyAll: true };
  }

  assignDenyAllProviderToolAllowlist(
    agentConfig,
    runtimeOverridesRecord,
    callerAllowedTools,
    callerToolAllowlist,
  );
  return { value: normalized, denyAll: true };
}

function hasValidDenyAllInjectedTools(value: Record<string, unknown>): boolean {
  if (ObjectHasOwn(value, "tools")) {
    const injectedTools = readOwn(value, "tools");
    if (
      injectedTools !== undefined &&
      !trustedSafeParseSucceeds(
        TrustedDenyAllInjectedToolsSafeParse,
        trustedDenyAllInjectedToolsSchema,
        injectedTools,
      )
    ) {
      return false;
    }
  }
  return true;
}

function assignDenyAllProviderToolAllowlist(
  agentConfig: Record<string, unknown>,
  runtimeOverridesRecord: Record<string, unknown>,
  callerAllowedTools: readonly string[] | undefined,
  callerToolAllowlist: readonly string[] | undefined,
): void {
  // Constant-time membership keeps the intersection linear in its inputs.
  const callerAllowedToolSet = callerAllowedTools === undefined
    ? undefined
    : createStringSet(callerAllowedTools);
  const callerToolAllowlistSet = callerToolAllowlist === undefined
    ? undefined
    : createStringSet(callerToolAllowlist);
  const providerTools = readOwnStringArray(agentConfig, "providerTools") ?? [];
  const allowedTools: string[] = [];
  const seenToolNames = new IntrinsicSet<string>();
  const droppedReservedNames: string[] = [];
  for (let index = 0; index < providerTools.length; index++) {
    const toolName = providerTools[index]!;
    if (setHas(seenToolNames, toolName)) continue;
    setAdd(seenToolNames, toolName);
    if (isReservedHostToolName(toolName)) {
      appendOwn(droppedReservedNames, toolName);
      continue;
    }
    if (callerAllowedToolSet !== undefined && !setHas(callerAllowedToolSet, toolName)) continue;
    if (callerToolAllowlistSet !== undefined && !setHas(callerToolAllowlistSet, toolName)) {
      continue;
    }
    appendOwn(allowedTools, toolName);
  }
  if (droppedReservedNames.length > 0) {
    agentLogger.warn(
      "Deny-all agent provider tools collide with host tool names; dropping them",
      { agentId: readOwn(agentConfig, "id"), droppedToolNames: droppedReservedNames },
    );
  }

  // Hosted preparation restricts through `allowedTools`; the agent-stream path
  // treats `allowedTools` as additive and restricts through `toolAllowlist`
  // (which also caps provider-native and caller-supplied tools). Set both.
  defineOwnData(runtimeOverridesRecord, "allowedTools", allowedTools);
  defineOwnData(runtimeOverridesRecord, "toolAllowlist", copyStringArray(allowedTools));
}

/**
 * Deny-all depends on the generated `runtimeOverrides.allowedTools` surviving
 * hosted override parsing; an override that fails it would be ignored and the
 * runtime-essential tools restored. Reject such invocations here instead.
 */
const getDenyAllRuntimeAgentRunInvocationSchema = defineSchema(() =>
  getRuntimeAgentRunInvocationSchema().superRefine((input, ctx) => {
    // Normalization leaves the authored selector in place when the raw config
    // fails validation. The Markdown schema also accepts false, so reject it
    // explicitly here instead of allowing an invalid config through.
    const agentConfig = ownField(input, "agentConfig");
    if (agentConfig && ownField(agentConfig, "tools") === false) {
      ctx.addIssue({
        code: "custom",
        message: "tools: false requires a valid bounded agentConfig",
        path: ["agentConfig", "tools"],
      });
    }
    const forwardedProps = ownField(input, "forwardedProps");
    const runtimeOverrides = forwardedProps && readOwn(forwardedProps, "runtimeOverrides");
    // Captured parser: replacing the live schema method after module load
    // cannot approve an invalid generated override.
    const parsed = IntrinsicReflectApply(
      TrustedDenyAllRuntimeOverridesSafeParse,
      trustedDenyAllRuntimeOverridesSchema,
      [runtimeOverrides],
    );
    const toolAllowlist = isPlainRecord(runtimeOverrides)
      ? readOwnStrictStringArray(runtimeOverrides, "toolAllowlist")
      : MALFORMED;
    if (
      !parsed.success || ownField(parsed.data, "allowedTools") === undefined ||
      toolAllowlist === undefined || toolAllowlist === MALFORMED
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "tools: false requires valid forwardedProps.runtimeOverrides (at most 100 provider tools, valid overrides); refusing to run without the deny-all allowlist",
        path: ["forwardedProps", "runtimeOverrides"],
      });
    }
  })
);
const trustedDenyAllRuntimeAgentRunInvocationSchema = getDenyAllRuntimeAgentRunInvocationSchema();
const TrustedDenyAllRuntimeAgentRunInvocationParse =
  trustedDenyAllRuntimeAgentRunInvocationSchema.parse;
const TrustedDenyAllRuntimeAgentRunInvocationSafeParse =
  trustedDenyAllRuntimeAgentRunInvocationSchema.safeParse;

/**
 * Trusted ingress parse. Unlike `getRuntimeAgentRunInvocationSchema()`, which
 * rejects `agentConfig.tools: false`, this accepts an authored deny-all and
 * maps it to the runtime wire shape (see the deny-all normalizer above).
 *
 * The value is validated as a copy made of null-prototype records, and the
 * parsed invocation is returned in null-prototype records too. Validation and
 * every later reader therefore see a field the value leaves out as undefined.
 */
export function parseRuntimeAgentRunInvocationValue(
  value: unknown,
  ingressCredentials?: RuntimeAgentIngressCredentials,
): InferSchema<ReturnType<typeof getRuntimeAgentRunInvocationSchema>> {
  const input = copyInvocationInput(value);
  const conflict = ingressCredentials === undefined
    ? undefined
    : mergeIngressCredentials(input, ingressCredentials);
  if (conflict !== undefined) throw new RuntimeAgentIngressCredentialConflictError(conflict);
  const credentialValues = replaceCredentialValuesWithPlaceholders(input);
  const normalized = normalizeDenyAllRuntimeAgentInvocationValue(input);
  const parsed = normalized.denyAll
    ? IntrinsicReflectApply(
      TrustedDenyAllRuntimeAgentRunInvocationParse,
      trustedDenyAllRuntimeAgentRunInvocationSchema,
      [normalized.value],
    )
    : IntrinsicReflectApply(
      TrustedRuntimeAgentRunInvocationParse,
      trustedRuntimeAgentRunInvocationSchema,
      [normalized.value],
    );
  return ownDataInvocation(parsed, credentialValues) as InferSchema<
    ReturnType<typeof getRuntimeAgentRunInvocationSchema>
  >;
}

/**
 * Host credentials the runtime took off sealed ingress headers, null when the
 * request did not carry the header.
 */
export interface RuntimeAgentIngressCredentials {
  readonly inferenceAuthToken: string | null;
  readonly sourceAuthToken: string | null;
}

/** Fields of `credentials` that may also arrive as ingress headers. */
const INGRESS_CREDENTIAL_FIELDS = ["inferenceAuthToken", "sourceAuthToken"] as const;

/**
 * An invocation whose body carries a credential that may arrive only as an
 * ingress header. The runtime refuses the request rather than use or drop the
 * body value. The message names the field only, never a value.
 */
export class RuntimeAgentIngressCredentialConflictError extends Error {
  constructor(readonly field: IngressCredentialField) {
    super(`credentials.${field} must arrive as its ingress header, not in the body`);
    this.name = "RuntimeAgentIngressCredentialConflictError";
  }
}

type IngressCredentialField = (typeof INGRESS_CREDENTIAL_FIELDS)[number];

/**
 * Put the ingress header credentials into the copied invocation, where the
 * schema validates them. The body must leave both fields out: a body that
 * carries either one, with or without its header, is returned as a conflict.
 * An invocation without a `credentials` record is left as it is: the header
 * credentials only accompany the body's `authToken`.
 */
function mergeIngressCredentials(
  input: unknown,
  ingressCredentials: RuntimeAgentIngressCredentials,
): IngressCredentialField | undefined {
  if (!isPlainRecord(input)) return undefined;
  const source = readOwn(input, "credentials");
  if (!isPlainRecord(source)) return undefined;
  // A new record, so a value that was kept rather than copied is never changed.
  const credentials = copyOwnDataRecord(source);
  defineOwnData(input, "credentials", credentials);
  for (let index = 0; index < INGRESS_CREDENTIAL_FIELDS.length; index++) {
    const field = INGRESS_CREDENTIAL_FIELDS[index]!;
    if (ObjectHasOwn(credentials, field)) return field;
    const header = ingressCredentials[field];
    if (header === null) continue;
    defineOwnData(credentials, field, header);
  }
  return undefined;
}

/**
 * Parse a value that carries invocation fields with own-data reads: `parse`
 * receives a copy made of null-prototype records whose credential strings are
 * placeholders, and its result is returned in null-prototype records with the
 * credential values put back. `parse` must throw when the copy is invalid.
 *
 * @internal
 */
export function parseInvocationOwnData<T>(value: unknown, parse: (input: unknown) => T): T {
  const input = copyInvocationInput(value);
  const credentialValues = replaceCredentialValuesWithPlaceholders(input);
  return ownDataInvocation(parse(input), credentialValues) as T;
}

/** A failed parse whose body credential differs from its ingress header. */
export interface RuntimeAgentIngressCredentialConflict {
  readonly success: false;
  readonly error: RuntimeAgentIngressCredentialConflictError;
}

/** Non-throwing form of `parseRuntimeAgentRunInvocationValue`, with the same own-data reads. */
export function safeParseRuntimeAgentRunInvocationValue(
  value: unknown,
): ReturnType<typeof trustedRuntimeAgentRunInvocationSchema.safeParse>;
/** As above, with the credentials taken off ingress headers merged into the validated copy. */
export function safeParseRuntimeAgentRunInvocationValue(
  value: unknown,
  ingressCredentials: RuntimeAgentIngressCredentials,
):
  | ReturnType<typeof trustedRuntimeAgentRunInvocationSchema.safeParse>
  | RuntimeAgentIngressCredentialConflict;
export function safeParseRuntimeAgentRunInvocationValue(
  value: unknown,
  ingressCredentials?: RuntimeAgentIngressCredentials,
):
  | ReturnType<typeof trustedRuntimeAgentRunInvocationSchema.safeParse>
  | RuntimeAgentIngressCredentialConflict {
  const input = copyInvocationInput(value);
  const conflict = ingressCredentials === undefined
    ? undefined
    : mergeIngressCredentials(input, ingressCredentials);
  if (conflict !== undefined) {
    const failure = ObjectCreate(null) as {
      success: false;
      error: RuntimeAgentIngressCredentialConflictError;
    };
    failure.success = false;
    failure.error = new RuntimeAgentIngressCredentialConflictError(conflict);
    return failure;
  }
  const credentialValues = replaceCredentialValuesWithPlaceholders(input);
  const normalized = normalizeDenyAllRuntimeAgentInvocationValue(input);
  const parsed = normalized.denyAll
    ? IntrinsicReflectApply(
      TrustedDenyAllRuntimeAgentRunInvocationSafeParse,
      trustedDenyAllRuntimeAgentRunInvocationSchema,
      [normalized.value],
    )
    : IntrinsicReflectApply(
      TrustedRuntimeAgentRunInvocationSafeParse,
      trustedRuntimeAgentRunInvocationSchema,
      [normalized.value],
    );
  // The result record always carries its own `success`, and `data` on success.
  if (!parsed.success) return parsed;
  const result = ObjectCreate(null) as Extract<typeof parsed, { success: true }>;
  result.success = true;
  result.data = ownDataInvocation(parsed.data, credentialValues) as typeof parsed.data;
  return result;
}

/** Schema for runtime agent run invocation.
 * @deprecated Use getRuntimeAgentRunInvocationSchema()
 */
export const RuntimeAgentRunInvocationSchema = lazySchema(getRuntimeAgentRunInvocationSchema);

/** Public API contract for runtime agent tool. */
export type RuntimeAgentTool = InferSchema<ReturnType<typeof getRuntimeAgentToolSchema>>;
/** Public API contract for runtime agent context item. */
export type RuntimeAgentContextItem = InferSchema<
  ReturnType<typeof getRuntimeAgentContextItemSchema>
>;
/** Context for runtime agent source. */
export type RuntimeAgentSourceContext = InferSchema<
  ReturnType<typeof getRuntimeAgentSourceContextSchema>
>;
/** Public API contract for runtime agent target kind. */
export type RuntimeAgentTargetKind = InferSchema<
  ReturnType<typeof getRuntimeAgentTargetKindSchema>
>;
/** Context for runtime agent project. */
export type RuntimeAgentProjectContext = InferSchema<
  ReturnType<typeof getRuntimeAgentProjectContextSchema>
>;
/** Public API contract for runtime agent validated claims. */
export type RuntimeAgentValidatedClaims = InferSchema<
  ReturnType<typeof getRuntimeAgentValidatedClaimsSchema>
>;
/** Context for runtime agent run. */
export type RuntimeAgentRunContext = InferSchema<
  ReturnType<typeof getRuntimeAgentRunContextSchema>
>;
/**
 * Public API contract for a signed runtime agent invocation.
 *
 * `credentials.authToken` authorizes control-plane and project operations.
 * `credentials.inferenceAuthToken`, when present, is separate run-scoped
 * authority for attributed Veryfront Cloud inference. Trusted runtime ingress
 * must keep that credential out of project callbacks, tools, logs, and durable
 * request payloads.
 */
export type RuntimeAgentRunInvocation = InferSchema<
  ReturnType<typeof getRuntimeAgentRunInvocationSchema>
>;

/** Request payload for runtime agent control plane stream. */
export type RuntimeAgentControlPlaneStreamRequest = {
  agentId: RuntimeAgentRunContext["agentId"];
  threadId: RuntimeAgentRunContext["conversationId"];
  runId: RuntimeAgentRunContext["runId"];
  effectiveDeadlineAt?: RuntimeAgentRunContext["effectiveDeadlineAt"];
  messageId?: RuntimeAgentRunContext["messageId"];
  taskId?: string;
  parentRunId?: Exclude<RuntimeAgentRunContext["parentRunId"], null | undefined>;
  messages: RuntimeAgentRunInvocation["messages"];
  tools: RuntimeAgentRunInvocation["tools"];
  context: RuntimeAgentRunInvocation["context"];
  allowDelegation?: RuntimeAgentRunInvocation["allowDelegation"];
  runtimeTargetKind: NonNullable<RuntimeAgentProjectContext["runtimeTargetKind"]>;
  runtimeTargetEnvironmentId?: RuntimeAgentProjectContext["runtimeTargetEnvironmentId"];
  executionEnvironmentId?: RuntimeAgentProjectContext["executionEnvironmentId"];
  runtimeTargetBranchId?: RuntimeAgentProjectContext["runtimeTargetBranchId"];
  sourceTargetEnvironmentId?: RuntimeAgentProjectContext["sourceTargetEnvironmentId"];
  sourceTargetBranchId?: RuntimeAgentProjectContext["sourceTargetBranchId"];
  credentials?: RuntimeAgentRunInvocation["credentials"];
  agentSource: RuntimeAgentRunInvocation["agentSource"];
  sourceProject?: RuntimeAgentRunInvocation["sourceProject"];
  agentEntrypoint?: RuntimeAgentRunInvocation["agentEntrypoint"];
  executionProject?: RuntimeAgentProjectContext;
  agentConfig?: RuntimeAgentRunInvocation["agentConfig"];
  forwardedProps?: RuntimeAgentRunInvocation["forwardedProps"];
  serverResolvedProviderReplayCheckpoints?: RuntimeAgentRunInvocation[
    "serverResolvedProviderReplayCheckpoints"
  ];
  serverResolvedTrustedHostedHistoryMessageIds?: RuntimeAgentRunInvocation[
    "serverResolvedTrustedHostedHistoryMessageIds"
  ];
  resumeToolCall?: RuntimeAgentRunInvocation["resumeToolCall"];
};

/** Builds runtime agent control plane stream request from invocation. */
export function buildRuntimeAgentControlPlaneStreamRequestFromInvocation(
  input: RuntimeAgentRunInvocation,
): RuntimeAgentControlPlaneStreamRequest {
  const sourceProject = input.sourceProject ?? input.run.project;
  return {
    agentId: input.run.agentId,
    ...(input.agentEntrypoint ? { agentEntrypoint: input.agentEntrypoint } : {}),
    threadId: input.run.conversationId,
    runId: input.run.runId,
    ...(input.run.effectiveDeadlineAt
      ? { effectiveDeadlineAt: input.run.effectiveDeadlineAt }
      : {}),
    messageId: input.run.messageId,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.run.parentRunId ? { parentRunId: input.run.parentRunId } : {}),
    messages: input.messages,
    tools: input.tools,
    context: input.context,
    ...(input.allowDelegation !== undefined ? { allowDelegation: input.allowDelegation } : {}),
    ...(input.sourceProject
      ? { sourceProject: input.sourceProject, executionProject: input.run.project }
      : {}),
    runtimeTargetKind: sourceProject.runtimeTargetKind ?? "main_branch",
    runtimeTargetEnvironmentId: sourceProject.runtimeTargetEnvironmentId ?? null,
    runtimeTargetBranchId: sourceProject.runtimeTargetBranchId ?? null,
    ...(sourceProject.sourceTargetEnvironmentId !== undefined
      ? { sourceTargetEnvironmentId: sourceProject.sourceTargetEnvironmentId }
      : {}),
    ...(sourceProject.sourceTargetBranchId !== undefined
      ? { sourceTargetBranchId: sourceProject.sourceTargetBranchId }
      : {}),
    ...(sourceProject.executionEnvironmentId
      ? { executionEnvironmentId: sourceProject.executionEnvironmentId }
      : {}),
    ...(input.credentials ? { credentials: input.credentials } : {}),
    agentSource: input.agentSource,
    ...(input.agentConfig ? { agentConfig: input.agentConfig } : {}),
    ...(input.forwardedProps ? { forwardedProps: input.forwardedProps } : {}),
    ...(input.serverResolvedProviderReplayCheckpoints !== undefined
      ? { serverResolvedProviderReplayCheckpoints: input.serverResolvedProviderReplayCheckpoints }
      : {}),
    ...(input.serverResolvedTrustedHostedHistoryMessageIds !== undefined
      ? {
        serverResolvedTrustedHostedHistoryMessageIds:
          input.serverResolvedTrustedHostedHistoryMessageIds,
      }
      : {}),
    ...(input.resumeToolCall ? { resumeToolCall: input.resumeToolCall } : {}),
  };
}

/** Parses runtime agent run invocation. */
export async function parseRuntimeAgentRunInvocation(
  request: Request,
): Promise<RuntimeAgentRunInvocation> {
  return parseRuntimeAgentRunInvocationValue(await parseAgUiJsonBody(request));
}

/** Error shape for parse runtime agent run invocation or. */
export async function parseRuntimeAgentRunInvocationOrError(
  request: Request,
): Promise<RuntimeAgentRunInvocation | Response> {
  return await parseAgUiJsonRequestOrError(
    () => parseRuntimeAgentRunInvocation(request),
    "Invalid runtime agent invocation",
  );
}
