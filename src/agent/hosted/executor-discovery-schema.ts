import { parseSourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import { encodePrivateText } from "#veryfront/security/private-text.ts";
import { privateByteLength } from "#veryfront/security/private-bytes.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { snapshotOwnDataRecords } from "#veryfront/security/own-data-record.ts";
import type { InferSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema, type JsonValue } from "#veryfront/schemas/index.ts";
import { defineError, snapshotVeryfrontError, VeryfrontError } from "#veryfront/errors/types.ts";
import {
  getRuntimeAgentMarkdownDefinitionSchema,
  getRuntimeAgentMcpToolApprovalPolicySchema,
  getRuntimeAgentMcpToolApprovalSchema,
} from "#veryfront/agent/runtime/agent-definition.ts";
import { executorAgentJson } from "./executor-agent-schema.ts";
import { hasControlCharacters, isWellFormedUtf16 } from "#veryfront/skill/string-safety.ts";

export const EXECUTOR_DISCOVERY_MAX_AGENTS = 256;
export const EXECUTOR_DISCOVERY_MAX_DEFINITION_BYTES = 64 * 1024;
const statuses = {
  EXECUTOR_DISCOVERY_INVALID_INPUT: 400,
  EXECUTOR_DISCOVERY_BINDING_MISMATCH: 403,
  EXECUTOR_DISCOVERY_INVALID_OUTPUT: 502,
  EXECUTOR_DISCOVERY_FAILED: 500,
  EXECUTOR_DISCOVERY_CLEANUP_FAILED: 500,
  EXECUTOR_DISCOVERY_BUSY: 409,
  EXECUTOR_DISCOVERY_NOT_READY: 409,
  EXECUTOR_DISCOVERY_CLOSED: 410,
  CONFIG_INVALID: 400,
  AGENT_NOT_FOUND: 404,
  ABORTED: 499,
} as const;
type FailureCode = keyof typeof statuses;

/** @internal Fixed registry-backed errors contain no source paths or project diagnostics. */
export class ExecutorDiscoveryError extends VeryfrontError {
  constructor(readonly code: FailureCode) {
    super(
      code,
      defineError({
        slug: code.toLowerCase().replaceAll("_", "-"),
        category: "AGENT",
        title: code,
        status: statuses[code],
      }),
    );
  }
}

export function discoveryFailureCode(error: unknown): FailureCode {
  if (error instanceof ExecutorDiscoveryError) return error.code;
  const slug = snapshotVeryfrontError(error)?.slug;
  if (
    slug === "config-invalid" || slug === "config-validation-failed" ||
    slug === "config-parse-error"
  ) return "CONFIG_INVALID";
  if (slug === "agent-not-found") return "AGENT_NOT_FOUND";
  return "EXECUTOR_DISCOVERY_FAILED";
}

export const getExecutorDiscoveryIdSchema = defineSchema((v) =>
  v.string().min(1).max(128).refine((id) =>
    id.trim() === id && !hasControlCharacters(id) && isWellFormedUtf16(id)
  )
);
export const getExecutorDiscoverySourceSchema = defineSchema((v) =>
  v.discriminatedUnion("type", [
    v.object({ type: v.literal("release"), releaseId: getExecutorDiscoveryIdSchema() }).strict(),
    v.object({
      type: v.literal("environment"),
      environmentName: getExecutorDiscoveryIdSchema(),
      releaseId: getExecutorDiscoveryIdSchema(),
    }).strict(),
  ])
);
export type ExecutorDiscoverySource = InferSchema<
  ReturnType<typeof getExecutorDiscoverySourceSchema>
>;
export const getExecutorDiscoveryAgentSourceSchema = defineSchema((v) =>
  v.enum(["auto", "code", "markdown"] as const)
);
export const getExecutorDiscoveryRequestSchema = defineSchema((v) => v.object({}).strict());
export const getExecutorAgentDescribeRequestSchema = defineSchema((v) =>
  v.object({ agentId: getExecutorDiscoveryIdSchema() }).strict()
);

export const getExecutorDiscoveryCandidatesSchema = defineSchema((v) =>
  v.object({
    codeAgentIds: v.array(getExecutorDiscoveryIdSchema()).max(EXECUTOR_DISCOVERY_MAX_AGENTS),
    markdownAgentIds: v.array(getExecutorDiscoveryIdSchema()).max(EXECUTOR_DISCOVERY_MAX_AGENTS),
  }).strict().refine((value) => {
    const ids = [...value.codeAgentIds, ...value.markdownAgentIds];
    return ids.length <= EXECUTOR_DISCOVERY_MAX_AGENTS && new Set(ids).size === ids.length;
  })
);

/** Preserve existing definition semantics while rejecting additional wire fields. */
export const getExecutorAgentDefinitionSchema = defineSchema((v) => {
  const ids = () => v.array(getExecutorDiscoveryIdSchema()).max(EXECUTOR_DISCOVERY_MAX_AGENTS);
  return getRuntimeAgentMarkdownDefinitionSchema().extend({
    id: getExecutorDiscoveryIdSchema(),
    tools: v.union([v.boolean(), ids()]).optional(),
    deniedTools: ids().optional(),
    delegates: ids().optional(),
    providerTools: ids().optional(),
    thinking: v.object({ enabled: v.boolean(), budgetTokens: v.number().positive().optional() })
      .strict().optional(),
    mcpServers: v.array(
      v.union([
        v.object({
          kind: v.literal("veryfront-api"),
          id: getExecutorDiscoveryIdSchema().optional(),
          toolPolicy: v.object({
            allow: ids().optional(),
            deny: ids().optional(),
            approval: getRuntimeAgentMcpToolApprovalSchema().optional(),
            approvalPolicy: getRuntimeAgentMcpToolApprovalPolicySchema().optional(),
          }).strict().optional(),
        }).strict(),
        v.object({
          kind: v.literal("veryfront-studio"),
          id: getExecutorDiscoveryIdSchema().optional(),
          required: v.boolean().optional(),
          toolPolicy: v.object({
            allow: ids().optional(),
            deny: ids().optional(),
            approval: getRuntimeAgentMcpToolApprovalSchema().optional(),
            approvalPolicy: getRuntimeAgentMcpToolApprovalPolicySchema().optional(),
          }).strict().optional(),
        }).strict(),
      ]),
    ).max(64).optional(),
  }).strict().refine((value) =>
    privateByteLength(encodePrivateText(privateJsonStringify(value))) <=
      EXECUTOR_DISCOVERY_MAX_DEFINITION_BYTES
  );
});

export const getExecutorDiscoveryDescriptionSchema = defineSchema((v) =>
  v.object({
    source: getExecutorDiscoverySourceSchema(),
    candidates: getExecutorDiscoveryCandidatesSchema(),
    defaultAgentId: getExecutorDiscoveryIdSchema(),
    definition: getExecutorAgentDefinitionSchema(),
    errorCount: v.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  }).strict().refine((value) => value.defaultAgentId === value.definition.id)
);

export const getExecutorAgentDescriptionSchema = defineSchema((v) =>
  v.object({
    source: getExecutorDiscoverySourceSchema(),
    definition: getExecutorAgentDefinitionSchema(),
  }).strict()
);

const getExecutorDiscoveryFailureSchema = defineSchema((v) =>
  v.object({
    ok: v.literal(false),
    code: v.enum(
      [
        "EXECUTOR_DISCOVERY_INVALID_INPUT",
        "EXECUTOR_DISCOVERY_BINDING_MISMATCH",
        "EXECUTOR_DISCOVERY_INVALID_OUTPUT",
        "EXECUTOR_DISCOVERY_FAILED",
        "EXECUTOR_DISCOVERY_CLEANUP_FAILED",
        "EXECUTOR_DISCOVERY_BUSY",
        "EXECUTOR_DISCOVERY_NOT_READY",
        "EXECUTOR_DISCOVERY_CLOSED",
        "CONFIG_INVALID",
        "AGENT_NOT_FOUND",
        "ABORTED",
      ] as const,
    ),
  }).strict()
);

export const getExecutorDiscoveryResultSchema = defineSchema((v) =>
  v.discriminatedUnion("ok", [
    v.object({ ok: v.literal(true), value: getExecutorDiscoveryDescriptionSchema() }).strict(),
    getExecutorDiscoveryFailureSchema(),
  ])
);
export const getExecutorAgentDescribeResultSchema = defineSchema((v) =>
  v.discriminatedUnion("ok", [
    v.object({ ok: v.literal(true), value: getExecutorAgentDescriptionSchema() }).strict(),
    getExecutorDiscoveryFailureSchema(),
  ])
);

/** Source-owned restrictions are read separately so existing agent.describe consumers remain compatible. */
export const executorSourcePolicyOperation = "project.source-policy";
export const getExecutorSourcePolicyResultSchema = defineSchema((v) =>
  v.discriminatedUnion("ok", [
    v.object({
      ok: v.literal(true),
      value: v.object({
        source: getExecutorDiscoverySourceSchema(),
        policy: v.unknown().transform(parseSourceIntegrationPolicyManifest),
      }).strict(),
    }).strict(),
    getExecutorDiscoveryFailureSchema(),
  ])
);

export function parseDiscoveryData<T>(schema: Schema<T>, value: unknown, output = false): T {
  try {
    const result = schema.safeParse(snapshotOwnDataRecords(value));
    if (result.success) return snapshotOwnDataRecords(result.data) as T;
  } catch {
    // Snapshot and validation failures share the fixed boundary diagnostic.
  }
  throw new ExecutorDiscoveryError(
    output ? "EXECUTOR_DISCOVERY_INVALID_OUTPUT" : "EXECUTOR_DISCOVERY_INVALID_INPUT",
  );
}

export function discoverySuccess(value: unknown): JsonValue {
  try {
    return executorAgentJson({ ok: true, value }, "EXECUTOR_AGENT_INPUT_TOO_LARGE");
  } catch {
    throw new ExecutorDiscoveryError("EXECUTOR_DISCOVERY_INVALID_OUTPUT");
  }
}
