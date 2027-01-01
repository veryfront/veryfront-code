import type { RuntimeConfigurationReference } from "#veryfront/agent/runtime/runtime-configuration-reference.ts";
import { INPUT_VALIDATION_FAILED } from "#veryfront/errors";
import { ControlPlaneRequestError } from "#veryfront/internal-agents/control-plane-auth.ts";
import { toolTestOperationsSchema } from "../tool-test-operations.ts";
import { MAX_TOOL_APPROVERS } from "#veryfront/tool/approval.ts";
import { parseDispatchUuid, parseProjectRunConfiguration } from "../project-run-configuration.ts";
import type { ProjectRunExecuteRequest, WorkflowResumeSignal } from "./contract.ts";
import { getOwnDataProperty, readOwnRecordProperty } from "./own-config.ts";

const TaskDate = Date;
const TaskDateParse = Date.parse;
const ArrayIsArray = Array.isArray;
const NumberIsFinite = Number.isFinite;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !ArrayIsArray(value);
}

function parseRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw INPUT_VALIDATION_FAILED.create({ detail: "Expected object" });
  return value;
}

function parseOptionalUrl(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${fieldName}` });
  }

  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${fieldName}` });
    }
    return url.toString();
  } catch {
    throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${fieldName}` });
  }
}

function parseRuntimeTargetKind(value: unknown): ProjectRunExecuteRequest["runtimeTargetKind"] {
  if (value === undefined || value === null) return undefined;
  if (value === "main_branch" || value === "environment" || value === "preview_branch") {
    return value;
  }
  throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid runtimeTargetKind" });
}

function parseOptionalNullableString(value: unknown, fieldName: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || value.length === 0) {
    throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${fieldName}` });
  }
  return value;
}

/**
 * Reject runtime target selections that carry no identifier for their kind.
 *
 * `validateRuntimeAgentTargetSelection` already treats these combinations as
 * invalid for the same selection, but that check runs on the agent invocation
 * contract, not on this wire format. Without it here, an `environment` target
 * missing its environment id — or a `preview_branch` target missing its branch
 * id — canonicalizes to the empty identifier, so every such request shares one
 * durable workflow namespace and can see another target's runs and approval
 * decision claims. An identifier belonging to a different kind is rejected for
 * the same reason: it is a malformed selection, not a namespace.
 *
 * A `main_branch` selection, or an omitted kind, is left alone. Omitted kinds
 * still reach this handler alongside a `runtimeTargetEnvironmentId` that
 * `executeTaskRun` reads as the legacy environment override, and
 * `canonicalWorkflowRedisTarget` already drops identifiers the default branch
 * does not own, so those cannot fork the namespace.
 */
export function validateRuntimeTargetSelection(
  kind: ProjectRunExecuteRequest["runtimeTargetKind"],
  environmentId: string | null | undefined,
  branchId: string | null | undefined,
): void {
  if (kind === "environment" && (!environmentId || branchId)) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "environment target requires runtimeTargetEnvironmentId and no runtimeTargetBranchId",
    });
  }
  if (kind === "preview_branch" && (!branchId || environmentId)) {
    throw INPUT_VALIDATION_FAILED.create({
      detail:
        "preview_branch target requires runtimeTargetBranchId and no runtimeTargetEnvironmentId",
    });
  }
}

function isValidTaskDeadline(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
      .test(value) ||
    !NumberIsFinite(TaskDateParse(value))
  ) return false;
  // Date.parse normalizes invalid days, so check the calendar date separately
  // from the timezone offset before accepting its instant.
  const day = value.slice(0, 10);
  const midnight = TaskDateParse(`${day}T00:00:00Z`);
  return NumberIsFinite(midnight) && new TaskDate(midnight).toISOString().slice(0, 10) === day;
}

function parseProjectRunAttempt(attempt: unknown): number | undefined {
  if (
    attempt !== undefined &&
    (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1)
  ) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid attempt" });
  }

  return attempt;
}

function parseProjectRunDeadline(deadlineAt: unknown): string | undefined {
  if (deadlineAt !== undefined && !isValidTaskDeadline(deadlineAt)) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid deadlineAt" });
  }

  return deadlineAt;
}

function parseSchemaSnapshotProtocol(value: unknown): 1 {
  if (value !== 1) throw new ControlPlaneRequestError(400, "Unsupported schema snapshot protocol");
  return 1;
}

/** A run with a captured configuration keeps its progress with its project. */
function parseWorkflowProgressStore(
  value: unknown,
  kind: ProjectRunExecuteRequest["kind"],
  runtimeConfiguration: RuntimeConfigurationReference | undefined,
): { workflow_progress_store?: "api" } {
  if (value === undefined) return {};
  if (value !== "api" || kind !== "workflow" || runtimeConfiguration !== undefined) {
    throw new ControlPlaneRequestError(400, "Unsupported workflow progress store");
  }
  return { workflow_progress_store: value };
}

function parseExecutionSource(
  value: Record<string, unknown>,
  kind: ProjectRunExecuteRequest["kind"],
) {
  // A distinct wire kind makes older receivers reject the request instead of ignoring its
  // release precondition. Execution and workflow storage retain the environment selector.
  if (value.runtimeTargetKind !== "environment_release") {
    if (value.runtimeTargetReleaseId !== undefined) {
      throw INPUT_VALIDATION_FAILED.create({ detail: "Unexpected runtimeTargetReleaseId" });
    }
    return { runtimeTargetKind: parseRuntimeTargetKind(value.runtimeTargetKind) };
  }
  const runtimeTargetReleaseId = value.runtimeTargetReleaseId;
  if (
    typeof runtimeTargetReleaseId !== "string" || !runtimeTargetReleaseId.trim() ||
    kind === "tool" || value.runtimeConfiguration !== undefined
  ) throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid release-bound runtime target" });
  return { runtimeTargetKind: "environment" as const, runtimeTargetReleaseId };
}

function parseExecutionKind(kind: unknown): ProjectRunExecuteRequest["kind"] {
  if (kind === "eval") {
    throw new ControlPlaneRequestError(
      400,
      "Run kind 'eval' is retired; use kind 'task' with target 'task:eval'",
    );
  }
  if (kind !== "task" && kind !== "workflow" && kind !== "tool") {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid run kind" });
  }
  return kind;
}

function validateExecutionTarget(
  kind: ProjectRunExecuteRequest["kind"],
  target: string,
  schemaProtocol: unknown,
) {
  if (kind === "task" && !target.startsWith("task:")) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid task target" });
  }
  if (kind === "workflow" && !target.startsWith("workflow:")) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid workflow target" });
  }
  if (kind === "tool" && !target.startsWith("tool:")) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid tool target" });
  }

  if (kind === "tool" && schemaProtocol !== undefined) {
    throw INPUT_VALIDATION_FAILED.create({
      detail: "Schema snapshot protocol is unavailable for tool runs",
    });
  }
}

function parseEvalTarget(
  value: unknown,
  kind: ProjectRunExecuteRequest["kind"],
  target: string,
): ProjectRunExecuteRequest["evalTarget"] {
  if (value === undefined) return undefined;
  const targetKind = readOwnRecordProperty(value, "kind");
  const id = readOwnRecordProperty(value, "id");
  if (
    kind !== "task" || target !== "task:eval" ||
    (targetKind !== "agent" && targetKind !== "tool") ||
    typeof id !== "string" || !id || id.length > 128 || id.trim() !== id
  ) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid evalTarget" });
  }
  const operations = readOwnRecordProperty(value, "delegatedIntegrationTools");
  if (operations !== undefined) {
    const parsed = toolTestOperationsSchema().safeParse(operations);
    if (targetKind !== "tool" || !parsed.success) {
      throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid evalTarget" });
    }
    return { kind: targetKind, id, delegatedIntegrationTools: parsed.data };
  }
  return { kind: targetKind, id };
}

export function parseExecuteRequest(value: unknown, pathRunId: string): ProjectRunExecuteRequest & {
  runtimeTargetReleaseId?: string;
} {
  if (!isRecord(value)) throw INPUT_VALIDATION_FAILED.create({ detail: "Expected object" });

  const runId = value.runId;
  const canonicalRunId = parseDispatchUuid(value.canonicalRunId, "canonicalRunId");
  const executionAttemptId = parseDispatchUuid(value.executionAttemptId, "executionAttemptId");
  const target = value.target;
  const projectId = value.projectId;

  if (typeof runId !== "string" || !runId) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid runId" });
  }
  if (runId !== pathRunId) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Run id does not match request path" });
  }
  const kind = parseExecutionKind(value.kind);
  if (typeof target !== "string" || !target) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid target" });
  }
  if (typeof projectId !== "string" || !projectId) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid projectId" });
  }
  validateExecutionTarget(kind, target, value.schema_snapshot_protocol);

  const evalTarget = parseEvalTarget(getOwnDataProperty(value, "evalTarget"), kind, target);
  const deadlineAt = parseProjectRunDeadline(value.deadlineAt);

  const attempt = parseProjectRunAttempt(value.attempt);

  const source = parseExecutionSource(value, kind);
  const { runtimeTargetKind } = source;
  const runtimeTargetEnvironmentId = parseOptionalNullableString(
    value.runtimeTargetEnvironmentId,
    "runtimeTargetEnvironmentId",
  );
  const runtimeTargetBranchId = parseOptionalNullableString(
    value.runtimeTargetBranchId,
    "runtimeTargetBranchId",
  );
  validateRuntimeTargetSelection(
    runtimeTargetKind,
    runtimeTargetEnvironmentId,
    runtimeTargetBranchId,
  );

  const runtimeConfiguration = parseProjectRunConfiguration(value.runtimeConfiguration, {
    projectId,
    canonicalRunId,
    executionAttemptId,
    runtimeTargetKind,
    runtimeTargetEnvironmentId,
    runtimeTargetBranchId,
  });
  return {
    ...(runtimeConfiguration ? { runtimeConfiguration } : {}),
    ...source,
    runId,
    ...(evalTarget ? { evalTarget } : {}),
    runCreatedByUserId: parseDispatchUuid(
      getOwnDataProperty(value, "runCreatedByUserId"),
      "runCreatedByUserId",
    ),
    ...(value.schema_snapshot_protocol === undefined
      ? {}
      : { schema_snapshot_protocol: parseSchemaSnapshotProtocol(value.schema_snapshot_protocol) }),
    ...parseWorkflowProgressStore(value.workflow_progress_store, kind, runtimeConfiguration),
    ...(canonicalRunId === undefined ? {} : { canonicalRunId }),
    ...(executionAttemptId === undefined ? {} : { executionAttemptId }),
    kind,
    target,
    projectId,
    runtimeAgUiEndpoint: parseOptionalUrl(value.runtimeAgUiEndpoint, "runtimeAgUiEndpoint"),
    runtimeTargetEnvironmentId,
    runtimeTargetBranchId,
    deadlineAt,
    attempt,
    config: parseRecord(value.config),
    input: value.input,
    parentRunId: parseOptionalNullableString(value.parentRunId, "parentRunId"),
    rootRunId: parseOptionalNullableString(value.rootRunId, "rootRunId"),
    ...(value.resume === undefined ? {} : { resume: parseResumeSignal(value.resume, kind) }),
  };
}

/** The resume field limits the control plane enforces on `POST /runs/{run_id}/resume`. */
const RESUME_ID_MAX_LENGTH = 256;
const RESUME_COMMENT_MAX_LENGTH = 4_000;

function parseBoundedString(
  value: unknown,
  fieldName: string,
  { minLength, maxLength }: { minLength: number; maxLength: number },
): string {
  if (typeof value !== "string" || value.length < minLength || value.length > maxLength) {
    throw INPUT_VALIDATION_FAILED.create({ detail: `Invalid ${fieldName}` });
  }
  return value;
}

function parseResumeId(value: unknown, fieldName: string): string {
  return parseBoundedString(value, fieldName, { minLength: 1, maxLength: RESUME_ID_MAX_LENGTH });
}

function parseResumeWaitId(value: unknown): { wait_id?: string } {
  return value === undefined ? {} : { wait_id: parseResumeId(value, "resume.wait_id") };
}

function parseResolvedApprovers(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_TOOL_APPROVERS) {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid resume.resolved_approvers" });
  }
  return value.map((key) => parseResumeId(key, "resume.resolved_approvers"));
}

function parseResumeSignal(
  value: unknown,
  kind: ProjectRunExecuteRequest["kind"],
): WorkflowResumeSignal {
  if (kind !== "workflow") {
    throw INPUT_VALIDATION_FAILED.create({ detail: "Only workflow runs can be resumed" });
  }
  if (!isRecord(value)) throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid resume" });
  switch (value.type) {
    case "approval": {
      if (typeof value.approved !== "boolean") {
        throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid resume.approved" });
      }
      return {
        type: "approval",
        node_id: parseResumeId(value.node_id, "resume.node_id"),
        approved: value.approved,
        approver: parseResumeId(value.approver, "resume.approver"),
        ...(value.resolved_approvers === undefined ? {} : {
          resolved_approvers: parseResolvedApprovers(value.resolved_approvers),
        }),
        ...(value.data === undefined ? {} : { data: value.data }),
        ...parseResumeWaitId(value.wait_id),
        // An empty comment is valid, as on the control plane's resume route.
        ...(value.comment === undefined ? {} : {
          comment: parseBoundedString(value.comment, "resume.comment", {
            minLength: 0,
            maxLength: RESUME_COMMENT_MAX_LENGTH,
          }),
        }),
      };
    }
    case "event":
      return {
        type: "event",
        name: parseResumeId(value.name, "resume.name"),
        ...(value.payload === undefined ? {} : { payload: value.payload }),
        ...parseResumeWaitId(value.wait_id),
      };
    case "deadline":
      return { type: "deadline", ...parseResumeWaitId(value.wait_id) };
    case "child_run":
      return { type: "child_run", wait_id: parseResumeId(value.wait_id, "resume.wait_id") };
    case "manual":
      return { type: "manual" };
    default:
      throw INPUT_VALIDATION_FAILED.create({ detail: "Invalid resume.type" });
  }
}
