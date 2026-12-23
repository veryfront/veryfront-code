import {
  type ApproverTarget,
  approverTargetKey,
  MAX_TOOL_APPROVERS,
  snapshotApproverTarget,
} from "#veryfront/tool/approval.ts";
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import type { BaseNodeConfig, RetryConfig, WorkflowContext, WorkflowNode } from "../types.ts";
import { isCanonicalNonEmptyString, validateNodeId } from "./validation.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { INTERNAL_DELAY_EVENT_NAME, INTERNAL_WAIT_KIND_FIELD } from "../timed-wait-state.ts";
import {
  MAX_WORKFLOW_CHILD_RUN_DEPENDENCIES,
  MAX_WORKFLOW_CHILD_RUN_ID_CODE_UNITS,
  MAX_WORKFLOW_CHILD_RUN_NODE_ID_CODE_UNITS,
} from "../limits.ts";

/** Options accepted by wait for approval. */
export interface WaitForApprovalOptions extends Omit<BaseNodeConfig, "checkpoint"> {
  message?: string;
  /** Literal payload or a function that derives it from workflow context. */
  payload?: unknown;
  timeout?: string | number;
  /** Name hosted approvers with user(), role() and list() from veryfront/tool. Legacy user:<id> strings also work. */
  approvers?: readonly (string | ApproverTarget)[];
  retry?: RetryConfig;
  skip?: (context: WorkflowContext) => boolean | Promise<boolean>;
  /**
   * Shape the approver's structured answer must satisfy. Submitting a
   * non-conformant answer is refused instead of persisted.
   */
  responseSchema?: Schema<unknown>;
}

/** Create a wait-for-approval node. Pauses until human approves/rejects. */
export function waitForApproval(id: string, options: WaitForApprovalOptions = {}): WorkflowNode {
  validateNodeId(id);
  // The control plane resolves at most this many; a longer list could pause but never resume.
  if ((options.approvers?.length ?? 0) > MAX_TOOL_APPROVERS) {
    throw INVALID_ARGUMENT.create({
      detail: `waitForApproval "${id}" approvers must list at most ${MAX_TOOL_APPROVERS} approvers`,
    });
  }

  return {
    id,
    config: {
      type: "wait",
      description: options.description,
      waitType: "approval",
      message: options.message ?? "Approval required",
      payload: options.payload,
      // Normalize before definition capture so snapshots and durable waits keep their string format.
      approvers: options.approvers?.map((target) =>
        typeof target === "string" ? target : approverTargetKey(snapshotApproverTarget(target))
      ),
      ...(options.responseSchema ? { responseSchema: options.responseSchema } : {}),
      timeout: options.timeout,
      checkpoint: true,
      retry: options.retry,
      skip: options.skip,
    },
  };
}

/** Options accepted by wait for event. */
export interface WaitForEventOptions extends Omit<BaseNodeConfig, "checkpoint"> {
  eventName: string;
  timeout?: string | number;
  retry?: RetryConfig;
  skip?: (context: WorkflowContext) => boolean | Promise<boolean>;
}

/** Options accepted by a durable wait for independently executed child runs. */
export interface WaitForRunsOptions extends Omit<BaseNodeConfig, "checkpoint" | "timeout"> {
  runIds: string[] | ((context: WorkflowContext) => string[]);
}

/** Pause until the control plane observes every referenced child run as terminal. */
export function waitForRuns(id: string, options: WaitForRunsOptions): WorkflowNode {
  validateNodeId(id);
  if (id.length > MAX_WORKFLOW_CHILD_RUN_NODE_ID_CODE_UNITS) {
    throw INVALID_ARGUMENT.create({ detail: `waitForRuns node id must be at most 255 code units` });
  }
  if (Array.isArray(options.runIds)) validateChildRunIds(id, options.runIds);

  return {
    id,
    config: {
      type: "wait",
      description: options.description,
      waitType: "child_run",
      runIds: options.runIds,
      checkpoint: true,
      retry: options.retry,
      skip: options.skip,
    },
  };
}

function validateChildRunIds(id: string, runIds: string[]): void {
  if (
    runIds.length === 0 || runIds.length > MAX_WORKFLOW_CHILD_RUN_DEPENDENCIES ||
    runIds.some((runId) =>
      !isCanonicalNonEmptyString(runId) ||
      runId.length > MAX_WORKFLOW_CHILD_RUN_ID_CODE_UNITS || !/^[a-zA-Z0-9_-]+$/.test(runId)
    )
  ) {
    throw INVALID_ARGUMENT.create({
      detail: `waitForRuns "${id}" requires 1 to 1000 run ids matching ` +
        `[a-zA-Z0-9_-]+ with at most 128 code units`,
    });
  }
}

/** Create a wait-for-event node. Pauses until external event is received. */
export function waitForEvent(id: string, options: WaitForEventOptions): WorkflowNode {
  validateNodeId(id);

  if (!isCanonicalNonEmptyString(options.eventName)) {
    throw INVALID_ARGUMENT.create({ detail: `waitForEvent "${id}" must specify an eventName` });
  }
  // The reserved delay transport name would make this wait indistinguishable
  // from a delay(): the runtime would never release it through a published
  // event, and its timeout would complete the node instead of failing the run.
  if (options.eventName === INTERNAL_DELAY_EVENT_NAME) {
    throw INVALID_ARGUMENT.create({
      detail: `waitForEvent "${id}" cannot use the reserved event name ` +
        `"${INTERNAL_DELAY_EVENT_NAME}"; use delay() for a timed pause`,
    });
  }

  return {
    id,
    config: {
      type: "wait",
      description: options.description,
      waitType: "event",
      eventName: options.eventName,
      timeout: options.timeout,
      checkpoint: true,
      retry: options.retry,
      skip: options.skip,
    },
  };
}

/** Create a simple delay/sleep node. */
export function delay(id: string, duration: string | number): WorkflowNode {
  validateNodeId(id);

  return {
    id,
    config: {
      type: "wait",
      waitType: "event",
      eventName: INTERNAL_DELAY_EVENT_NAME,
      timeout: duration,
      checkpoint: false,
      // Explicit marker, so a delay stays a delay through definition capture
      // and persistence without leaning on the reserved-name fallback.
      [INTERNAL_WAIT_KIND_FIELD]: "delay",
    } as WorkflowNode["config"],
  };
}
