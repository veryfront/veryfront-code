/**
 * Request and response of one project run execution.
 *
 * @module server/handlers/request/project-run/contract
 */

import type { RuntimeConfigurationReference } from "#veryfront/agent/runtime/runtime-configuration-reference.ts";
import type { JsonSchema } from "#veryfront/extensions/schema/index.ts";
import type { SchemaViolation } from "#veryfront/task/io-contract.ts";
import type { AGENT_NOT_FOUND_CODE } from "#veryfront/workflow/runtime/workflow-run-control.ts";

export interface ProjectRunExecuteRequest {
  /** Private immutable selection covered by the control-plane signature. */
  runtimeConfiguration?: RuntimeConfigurationReference;
  schema_snapshot_protocol?: 1;
  /** Workflow runs: keep the run's progress in the control plane. Absent: the store this server is set up with. */
  workflow_progress_store?: "api";
  runId: string;
  /** Persisted Run UUID authenticated by the control-plane request signature. */
  canonicalRunId?: string;
  /** Persisted creator from the signed dispatch, independent of tool arguments and eval config. */
  runCreatedByUserId?: string;
  /** The target selected at admission, independent of the current branch contents. */
  evalTarget?: {
    kind: "agent" | "tool";
    id: string;
    delegatedIntegrationTools?: readonly string[];
  };
  /** Current dispatch lease identity, included in the signed body for captured execution. */
  executionAttemptId?: string;
  kind: "task" | "workflow" | "tool";
  target: string;
  projectId: string;
  runtimeAgUiEndpoint?: string;
  runtimeTargetKind?: "main_branch" | "environment" | "preview_branch";
  runtimeTargetEnvironmentId?: string | null;
  runtimeTargetBranchId?: string | null;
  deadlineAt?: string;
  /** 1-based attempt under the run's backoff_limit; tasks read it as ctx.attempt. */
  attempt?: number;
  config?: Record<string, unknown>;
  /** Business input: any JSON value. Absent when the run was created without input. */
  input?: unknown;
  parentRunId?: string | null;
  rootRunId?: string | null;
  /** Why a waiting workflow run is dispatched again (#2102, #2110). Absent on a first dispatch. */
  resume?: WorkflowResumeSignal;
}

/**
 * The decision or deadline that releases a waiting workflow run, sent by the
 * control plane when it re-dispatches the same run id. Approval and event
 * decisions come from `POST /runs/{run_id}/resume` (#2102); `deadline` means
 * the pause's earliest wake-up or timeout has passed (#2110).
 */
export type WorkflowResumeSignal =
  | {
    type: "approval";
    node_id: string;
    approved: boolean;
    comment?: string;
    /** Structured response for an approval declared with a `responseSchema`. */
    data?: unknown;
    approver: string;
    /** Selectors the control plane resolved and checked for this person. */
    resolved_approvers?: string[];
    wait_id?: string;
  }
  | { type: "event"; name: string; payload?: unknown; wait_id?: string }
  | { type: "deadline"; wait_id?: string }
  | { type: "child_run"; wait_id: string }
  /** Continue a run that paused at a safe boundary on a manual pause request. It names no wait. */
  | { type: "manual" };

export interface WorkflowWaitingDependency {
  kind: "run";
  run_id: string;
  correlation: { kind: "workflow_node"; id: string };
}

/** What a paused workflow run waits on, reported with `status: "waiting"` (#2085, #2102, #2110). */
export interface WorkflowWaitingDetails {
  pending_approvals?: string[];
  /** A separate, lossless list. An empty selection must refuse the step even when its card is withheld. */
  approval_approvers?: { node_id: string; approvers: readonly string[] }[];
  /** The first awaited event name; `events` lists every one. */
  event?: string;
  events?: string[];
  /**
   * Identifies this pause boundary. The control plane sends it back with a
   * resume decision so a retried dispatch never applies the decision to a
   * later boundary the run reached in the meantime (#2102).
   */
  wait_id?: string;
  /** Earliest `delay()` wake-up or approval/event timeout, as an ISO timestamp. */
  resume_at?: string;
  /**
   * The `responseSchema` of each pending approval node, keyed by node id
   * (veryfront-issue-inbox#5586). The control plane checks a resume's `data`
   * against a reported JSON Schema before it re-dispatches the run:
   * - a JSON Schema: the node's responseSchema;
   * - `null`: the node declares one this report cannot carry (too large, not
   *   expressible, optional, or unreadable); the runtime alone checks the answer;
   * - no entry: the node declares none, so the control plane refuses `data`.
   */
  approval_response_schemas?: Record<string, JsonSchema | null>;
  /**
   * What each pending approval step asks its approver, keyed by node id
   * (veryfront-issue-inbox#5671): its `message` and the `payload` it decides
   * on. The control plane shows them on the step's Approval card. A payload
   * past {@link MAX_APPROVAL_PAYLOAD_BYTES} is left out; a step with neither
   * has no entry.
   */
  approval_requests?: Record<string, { message?: string; payload?: unknown }>;
}

/**
 * A direct run refuses a tool that declares a static or per-call approval policy.
 * `error_detail` carries `{ approval }`, the tool's published approval metadata,
 * so the caller can see who would have to decide (veryfront-issue-inbox#6076).
 */
export const TOOL_APPROVAL_REQUIRED_CODE = "TOOL_APPROVAL_REQUIRED";

export interface ProjectRunExecuteResponse {
  success: boolean;
  /** Lifecycle outcome. Sent for a pause, which `success` alone cannot express (#2085). */
  status?: "waiting";
  waiting_reason?: "approval" | "event" | "child_run" | "manual_pause";
  /** Every independently durable run that must terminate before this workflow continues. */
  waiting_on?: WorkflowWaitingDependency[];
  waiting?: WorkflowWaitingDetails;
  result?: unknown;
  logs?: string | null;
  error?: string | null;
  error_code?:
    | "RUN_TIMEOUT"
    | "INPUT_VALIDATION_FAILED"
    | "OUTPUT_VALIDATION_FAILED"
    | "OUTPUT_TOO_LARGE"
    | "TASK_FILESYSTEM_READ_ONLY"
    | "TASK_EXECUTION_FAILED"
    /** The tool declares a static or per-call approval policy (#6076). */
    | typeof TOOL_APPROVAL_REQUIRED_CODE
    | typeof AGENT_NOT_FOUND_CODE;
  /**
   * Structured failure detail, such as schema validation errors, or
   * `{ size_bytes, limit_bytes }` for `OUTPUT_TOO_LARGE`.
   */
  error_detail?: unknown;
  /**
   * The task threw a RetryableError, or a knowledge ingest failed only on a
   * transient provider error; the API may start another attempt.
   */
  retryable?: true;
  duration_ms?: number;
  artifacts?: unknown[];
  /** sha256 of the canonical declared input schema (task and workflow runs), or `null` when none. */
  input_schema_sha256?: string | null;
  /** sha256 of the canonical declared output schema (task and workflow runs), or `null` when none. */
  output_schema_sha256?: string | null;
  /** A recorded, non-fatal schema mismatch (warning phase), or `null`. */
  schema_violation?: SchemaViolation | null;
}

/** The id a run target names, without its kind. */
export function stripTargetPrefix(target: string, prefix: "task:" | "workflow:" | "tool:"): string {
  return target.slice(prefix.length);
}
