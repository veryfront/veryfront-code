/**
 * A tool approval channel on a workflow store (memory, Redis, or any `WorkflowBackend`). Each gated
 * call becomes a workflow approval on a run of its own, so a decision made by another process on
 * the same store settles it, and the workflow `ApprovalManager` enforces who may decide.
 */
import { INVALID_ARGUMENT, NOT_SUPPORTED } from "#veryfront/errors";
import type { ToolApprovalGate } from "#veryfront/tool/approval.ts";
import {
  type CallbackApprovalAnswer,
  type CallbackApprovalGateOptions,
  createCallbackApprovalGate,
  normalizeApprovalIdentity,
} from "#veryfront/tool/approval-callback-gate.ts";
import { fillToolApprovalSummary } from "#veryfront/tool/approval-summary.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { generateId, type WorkflowRun } from "./types.ts";
import { updateRunIfStatus, type WorkflowBackend } from "./backends/types.ts";
import { ApprovalManager } from "./runtime/approval-manager.ts";

/** The workflow id every tool approval run carries. */
export const TOOL_APPROVAL_WORKFLOW_ID = "veryfront.tool-approval";
/** The wait node a tool approval run parks on. */
const APPROVAL_NODE_ID = "approval";
const DEFAULT_POLL_INTERVAL_MS = 1000;
const ACTIVE_STATUSES: WorkflowRun["status"][] = ["pending", "running", "waiting"];

/** What a tool approval run's approval carries about its call. */
export interface WorkflowToolApprovalCall {
  toolName: string;
  toolCallId?: string;
  input: Record<string, unknown>;
  mcpServerId?: string;
  toolTitle?: string;
  /** Arguments of `input` that only the approvers may read. */
  sensitiveArguments?: readonly string[];
}

/** A gated call waiting on the store, as an approver reads it. */
export interface PendingWorkflowToolApproval {
  runId: string;
  approvalId: string;
  /** The line the approver reads: the tool's summary, or `Approve <tool>`. */
  message: string;
  call: WorkflowToolApprovalCall;
  /** Who may approve it. */
  approvers: readonly string[];
  /** Who started the run; they may not approve it. */
  requestedBy?: string;
  requestedAt: Date;
  expiresAt?: Date;
}

/** One approver's answer to a pending call. */
export interface WorkflowToolApprovalDecision {
  runId: string;
  approvalId: string;
  /** Who answers. Must be a named approver, never the requester or a maker. */
  responder: string;
  approved: boolean;
  comment?: string;
}

/** Options for {@link createWorkflowApprovalGate}. */
export interface WorkflowApprovalGateOptions {
  /**
   * The store the approvals live on. It must support `getPendingApproval`, `savePendingApprovalIfAbsent`
   * and `updateRunIfStatus`, as `MemoryBackend` and `RedisBackend` do.
   */
  backend: WorkflowBackend;
  /**
   * The identities a policy's approvers stand for. Defaults to the ids of its `user()` entries;
   * resolve `role()` and `list()` entries here. Nobody resolved refuses the call.
   */
  resolveApprovers?: CallbackApprovalGateOptions["resolveApprovers"];
  /** How often a waiting call reads the store for a decision. Default 1000 ms. */
  pollIntervalMs?: number;
}

/** A workflow store approval channel: one gate per run, and the approver side. */
export interface WorkflowApprovalGate {
  /** The approval gate for one run. Pass it as `requestToolApproval` in the tool execution context. */
  forRun(run: {
    requester: string;
    makers?: readonly string[];
    /** The run's id; with it, each call is announced on its stream so the chat shows it waits. */
    runId?: string;
    /** The run's conversation, when it has one. */
    threadId?: string;
  }): ToolApprovalGate;
  /** The gated calls still waiting for a decision. */
  pending(): Promise<PendingWorkflowToolApproval[]>;
  /** Record an approver's decision. Throws `PERMISSION_DENIED` when this responder may not decide. */
  decide(decision: WorkflowToolApprovalDecision): Promise<void>;
}

/**
 * Create a tool approval channel on a workflow store, with four-eyes and fail-closed rules.
 *
 * Gated calls wait on the store until a named approver other than the person who started the run
 * (and other than any maker) decides them; a call that nobody may approve, that expires or that the
 * store fails on is refused.
 */
export function createWorkflowApprovalGate(
  options: WorkflowApprovalGateOptions,
): WorkflowApprovalGate {
  const { backend } = options;
  if (!backend || typeof backend.getPendingApproval !== "function") {
    throw NOT_SUPPORTED.create({
      detail: "A workflow approval gate needs a backend that supports getPendingApproval",
    });
  }
  // Granting a call moves its run from waiting to completed in one step; a backend that can only
  // read and then write could overwrite a cancellation and run a withdrawn call.
  if (typeof backend.updateRunIfStatus !== "function") {
    throw NOT_SUPPORTED.create({
      detail: "A workflow approval gate needs a backend that supports updateRunIfStatus",
    });
  }
  if (typeof backend.savePendingApprovalIfAbsent !== "function") {
    throw NOT_SUPPORTED.create({
      detail: "A workflow approval gate needs a backend that supports savePendingApprovalIfAbsent",
    });
  }
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw INVALID_ARGUMENT.create({ detail: "pollIntervalMs must be a positive number" });
  }
  // No timers: each gate settles its own calls, and decisions arrive through `decide`.
  const manager = new ApprovalManager({
    backend,
    expirationCheckInterval: 0,
    decisionClaimCheckInterval: 0,
  });

  const forRun: WorkflowApprovalGate["forRun"] = ({ requester, makers, runId, threadId }) => {
    const runs = new Map<string, string>();
    const inner = createCallbackApprovalGate({
      requester,
      ...(makers ? { makers } : {}),
      ...(runId ? { run: { runId, ...(threadId ? { threadId } : {}) } } : {}),
      ...(options.resolveApprovers ? { resolveApprovers: options.resolveApprovers } : {}),
      open: async (ticket) => {
        const runId = generateId("run");
        const now = new Date();
        const call: WorkflowToolApprovalCall = {
          toolName: ticket.request.toolName,
          ...(ticket.request.toolCallId ? { toolCallId: ticket.request.toolCallId } : {}),
          input: ticket.request.input,
          ...(ticket.request.mcpServerId ? { mcpServerId: ticket.request.mcpServerId } : {}),
          ...(ticket.request.toolTitle ? { toolTitle: ticket.request.toolTitle } : {}),
          ...(ticket.request.sensitiveArguments
            ? { sensitiveArguments: [...ticket.request.sensitiveArguments] }
            : {}),
        };
        const run: WorkflowRun = {
          id: runId,
          workflowId: TOOL_APPROVAL_WORKFLOW_ID,
          status: "waiting",
          input: call,
          nodeStates: {
            [APPROVAL_NODE_ID]: {
              nodeId: APPROVAL_NODE_ID,
              status: "running",
              attempt: 1,
              startedAt: now,
            },
          },
          currentNodes: [APPROVAL_NODE_ID],
          context: { input: call },
          checkpoints: [],
          pendingApprovals: [],
          createdAt: now,
          startedAt: now,
          sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
        };
        await backend.createRun(run);
        let approval: Awaited<ReturnType<ApprovalManager["createApproval"]>>;
        try {
          approval = await manager.createApproval(
            run,
            APPROVAL_NODE_ID,
            {
              type: "wait",
              waitType: "approval",
              message: fillToolApprovalSummary(ticket.request.policy.summary, call.input) ??
                `Approve ${call.toolTitle ?? call.toolName}`,
              payload: call,
              approvers: [...ticket.approvers],
              timeout: Math.max(1, ticket.expiresAt.getTime() - now.getTime()),
            },
            run.context,
            { requestedBy: ticket.requester, makers: ticket.makers, notify: false },
          );
        } catch (error) {
          // No approval id reaches the gate, so end the run here rather than leave it waiting.
          await updateRunIfStatus(backend, runId, ACTIVE_STATUSES, {
            status: "failed",
            error: { message: "Tool approval could not be recorded" },
            completedAt: new Date(),
          }).catch(() => undefined);
          throw error;
        }
        runs.set(approval.approvalId, runId);
        return approval.approvalId;
      },
      wait: async (approvalId, signal) => {
        const runId = runs.get(approvalId);
        if (runId === undefined) throw NOT_SUPPORTED.create({ detail: "Unknown approval" });
        while (!signal.aborted) {
          const answer = await readSettledDecision(backend, runId, approvalId);
          if (answer !== undefined) {
            runs.delete(approvalId);
            return answer;
          }
          await delay(pollIntervalMs, signal);
        }
        throw NOT_SUPPORTED.create({ detail: "Stopped waiting for the approval" });
      },
      close: async (approvalId, outcome) => {
        const runId = runs.get(approvalId);
        runs.delete(approvalId);
        if (runId === undefined) return;
        await backend.updateApproval(runId, approvalId, {
          approved: false,
          approver: "system",
          comment: outcome === "expired" ? "Approval expired" : "Approval withdrawn",
        });
        await updateRunIfStatus(backend, runId, ACTIVE_STATUSES, {
          status: outcome === "expired" ? "failed" : "cancelled",
          ...(outcome === "expired" ? { error: { message: "Tool approval expired" } } : {}),
          completedAt: new Date(),
        });
        await backend.finalizeApprovalDecision?.(runId, approvalId);
      },
    });
    return (request, signal) => {
      // Decisions on the store carry no sign-in time, so a policy that needs a recent sign-in
      // cannot be met here: refuse it before anyone is asked.
      if (request.policy.stepUpSeconds !== undefined) {
        return Promise.resolve({
          approved: false,
          outcome: "denied",
          reason: "this approval channel cannot check how recently the approver signed in.",
        });
      }
      return inner(request, signal);
    };
  };

  return {
    forRun,
    async pending() {
      const list = backend.listPendingApprovals?.bind(backend);
      if (!list) {
        throw NOT_SUPPORTED.create({
          detail: "Listing approvals needs a backend that supports listPendingApprovals",
        });
      }
      const entries = await list({ workflowId: TOOL_APPROVAL_WORKFLOW_ID, status: "pending" });
      return entries.map(({ runId, approval }) => ({
        runId,
        approvalId: approval.id,
        message: approval.message,
        call: approval.payload as WorkflowToolApprovalCall,
        approvers: [...(approval.approvers ?? [])],
        ...(approval.requestedBy === undefined ? {} : { requestedBy: approval.requestedBy }),
        requestedAt: approval.requestedAt,
        ...(approval.expiresAt === undefined ? {} : { expiresAt: approval.expiresAt }),
      }));
    },
    async decide({ runId, approvalId, responder, approved, comment }) {
      const run = await backend.getRun(runId);
      if (run?.workflowId !== TOOL_APPROVAL_WORKFLOW_ID) {
        throw INVALID_ARGUMENT.create({ detail: `Not a tool approval run: ${runId}` });
      }
      if (run.status !== "waiting") {
        throw INVALID_ARGUMENT.create({ detail: `The tool approval run is ${run.status}` });
      }
      // Approvers are stored normalized, so the responder is compared the same way.
      const who = normalizeApprovalIdentity(responder) ?? "";
      if (approved) await manager.approve(runId, approvalId, who, comment);
      else await manager.reject(runId, approvalId, who, comment);
    },
  };
}

/**
 * The decision once the workflow run reflects it, or undefined while it is still pending. The run's
 * approval node, not the approval record, is the source: `ApprovalManager` completes the node only
 * after the decision is durable and reconciled. An approval counts only when the run then moves
 * from waiting to completed; a run that was cancelled or failed meanwhile refuses the call.
 */
async function readSettledDecision(
  backend: WorkflowBackend,
  runId: string,
  approvalId: string,
): Promise<CallbackApprovalAnswer | undefined> {
  const run = await backend.getRun(runId);
  if (!run) throw NOT_SUPPORTED.create({ detail: "The approval run left the store" });
  const node = run.nodeStates[APPROVAL_NODE_ID];
  const output = node?.status === "completed"
    ? node.output as { approved?: unknown; approver?: unknown; comment?: unknown } | undefined
    : undefined;
  if (output === undefined) {
    if (ACTIVE_STATUSES.includes(run.status)) return undefined;
    // The run ended without a decision (cancelled through run control, say): nothing may run.
    throw NOT_SUPPORTED.create({ detail: "The approval run ended without a decision" });
  }
  const approved = output.approved === true;
  const answer: CallbackApprovalAnswer = {
    approved,
    responder: typeof output.approver === "string" ? output.approver : "",
    ...(typeof output.comment === "string" && output.comment ? { comment: output.comment } : {}),
  };
  if (approved) {
    const completed = await updateRunIfStatus(backend, runId, ["waiting"], {
      status: "completed",
      currentNodes: [],
      completedAt: new Date(),
    });
    if (!completed) {
      throw NOT_SUPPORTED.create({ detail: "The approval run left the waiting state" });
    }
  }
  await backend.finalizeApprovalDecision?.(runId, approvalId);
  return answer;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  // A call withdrawn while the store was read must not leave a timer behind.
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}
