/**
 * Approval channel for local development: while `veryfront dev` runs, a
 * gated call waits in the local chat, and the developer approves or denies their own call there.
 *
 * Self-approval exists only here. The dev command installs the channel for its own process
 * ({@link installDevApprovalGate}); `veryfront start`, deployed projects and Cloud never install it, so a
 * gated call there keeps failing closed without a host channel. A chat request gets the channel only
 * when it reaches the dev server straight from the developer's machine ({@link devApprovalGateFor}), and
 * a decision is accepted only the same way, at the URL the call announced.
 *
 * The developer is the only checker here, so a policy's `approvers`, `quorum` and `escalation` decide nothing: the
 * dev channel has no escalation and ignores it.
 */
import { buildInputRequestLifecycleDataEvent } from "#veryfront/agent/input/request-lifecycle.ts";
import { isTrustedLocalControlRequest } from "#veryfront/security/http/local-control-request.ts";
import {
  carryLocalAdmission,
  wasAdmittedLocally,
} from "#veryfront/security/http/application-request.ts";
import { agentLogger } from "#veryfront/utils/logger/index.ts";
import { INTERNAL_ENDPOINTS } from "#veryfront/utils/constants/server.ts";
import type { ToolApprovalDecision, ToolApprovalGate, ToolApprovalRequest } from "./approval.ts";
import { fillToolApprovalSummary } from "./approval-summary.ts";

/** Where the local chat posts a decision: this prefix, then the call's approval id. */
export const DEV_TOOL_APPROVAL_PATH_PREFIX = INTERNAL_ENDPOINTS.DEV_TOOL_APPROVALS;

/** How long a call waits for the developer when the tool names no expiry. */
const DEFAULT_EXPIRES_IN_SECONDS = 30 * 60;
/** Never wait past what the platform allows (7 days). */
const MAX_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The same decision form a Cloud approval carries, so the chat reads it as an approval card. */
const DECISION_FIELDS = [
  {
    name: "decision",
    type: "radio",
    label: "Decision",
    required: true,
    options: [
      { value: "approve", label: "Approve" },
      { value: "deny", label: "Deny" },
    ],
  },
];

/** What the developer answered. */
export type DevApprovalAnswer = "approve" | "deny";

interface Pending {
  settle: (answer: DevApprovalAnswer) => void;
  /** Nobody answered: the dev server is stopping. */
  withdraw: () => void;
}

let installed: Map<string, Pending> | undefined;

/**
 * Turns the dev approval channel on for this process. Only the `veryfront dev` command calls it. Returns
 * the function that turns it off again, withdrawing every call still waiting.
 */
export function installDevApprovalGate(): () => void {
  const pending = new Map<string, Pending>();
  installed = pending;
  const stopCarrying = carryLocalAdmission(isTrustedLocalControlRequest);
  return () => {
    stopCarrying();
    if (installed === pending) installed = undefined;
    // Withdrawing removes the call from the map; a Map keeps iterating safely past deleted entries.
    for (const call of pending.values()) call.withdraw();
    pending.clear();
  };
}

/** Whether the dev approval channel is on in this process. */
export function isDevApprovalGateInstalled(): boolean {
  return installed !== undefined;
}

/**
 * The approval channel for one local chat run, or undefined. Undefined unless the dev command installed
 * the channel and the chat request came straight from the developer's machine: a request through a
 * proxy, another host or another site never gets one, so its gated calls keep failing closed.
 */
export function devApprovalGateFor(
  request: Request,
  run: { runId: string; threadId?: string; signal?: AbortSignal },
): ToolApprovalGate | undefined {
  // A project chat route sees a detached copy of the request, so the verdict taken on the
  // transport request at the detach boundary counts too.
  if (!installed || !(wasAdmittedLocally(request) || isTrustedLocalControlRequest(request))) {
    return undefined;
  }
  const pending = installed;
  const conversationId = run.threadId && UUID.test(run.threadId.toLowerCase())
    ? run.threadId.toLowerCase()
    : crypto.randomUUID();
  // A call waits only as long as the chat request: when the developer stops the chat, it is withdrawn.
  // The run of a saved chat outlives the request and brings its own signal.
  const chatSignal = run.signal ?? request.signal;
  return (toolRequest, signal) => {
    // The dev server stopped after this run took the gate: nobody can answer any more.
    if (installed !== pending) return Promise.resolve({ approved: false, outcome: "withdrawn" });
    const lifetime = signal ? AbortSignal.any([chatSignal, signal]) : chatSignal;
    return waitForDeveloper(pending, toolRequest, run.runId, conversationId, lifetime);
  };
}

/**
 * Settles a waiting call with the developer's answer. Returns false when no call waits under this id:
 * it was decided already, withdrawn, or never existed.
 */
export function answerDevApproval(id: string, answer: DevApprovalAnswer): boolean {
  const call = installed?.get(id.toLowerCase());
  if (!call) return false;
  call.settle(answer);
  return true;
}

function waitForDeveloper(
  pending: Map<string, Pending>,
  request: ToolApprovalRequest,
  runId: string,
  conversationId: string,
  signal: AbortSignal | undefined,
): Promise<ToolApprovalDecision> {
  const id = crypto.randomUUID();
  const createdAt = new Date();
  const seconds = Math.min(
    request.policy.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS,
    MAX_EXPIRES_IN_SECONDS,
  );
  const expiresAt = new Date(createdAt.getTime() + seconds * 1000);
  const title = fillToolApprovalSummary(request.policy.summary, request.input) ??
    `Approve ${request.toolName}`;

  const announce = (
    status: "open" | "submitted" | "cancelled" | "expired",
    decision?: "approved" | "denied",
  ) => {
    const publish = request.publishDataEvent;
    if (!publish) return;
    const now = new Date().toISOString();
    // `dev_decision_url` is what tells the local chat it may decide this call itself.
    let metadata: Record<string, string> | null = null;
    if (status === "open") metadata = { dev_decision_url: `${DEV_TOOL_APPROVAL_PATH_PREFIX}${id}` };
    else if (decision) metadata = { decision };
    try {
      void Promise.resolve(publish(buildInputRequestLifecycleDataEvent({
        action: status === "open" ? "created" : "updated",
        inputRequest: {
          id,
          conversationId,
          runId,
          ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
          kind: "form",
          status,
          requestedResponderType: "human",
          title,
          description: null,
          fields: DECISION_FIELDS,
          recommendations: null,
          metadata,
          createdAt: createdAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
          submittedAt: status === "submitted" ? now : null,
          cancelledAt: status === "cancelled" ? now : null,
          expiredAt: status === "expired" ? now : null,
          latestResponse: null,
        },
      }))).catch(() => undefined);
    } catch (error) {
      // Best effort, as for Cloud approvals: a stream that cannot take the event never changes the decision.
      agentLogger.warn("Could not announce the dev tool approval on the call's stream", {
        toolName: request.toolName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return new Promise<ToolApprovalDecision>((resolve) => {
    let done = false;
    const finish = (decision: ToolApprovalDecision) => {
      if (done) return;
      done = true;
      pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(decision);
    };
    const onAbort = () => {
      announce("cancelled");
      finish({ approved: false, outcome: "withdrawn" });
    };
    const timer = setTimeout(() => {
      announce("expired");
      finish({ approved: false, outcome: "expired" });
    }, seconds * 1000);
    if (signal?.aborted) {
      clearTimeout(timer);
      done = true;
      resolve({ approved: false, outcome: "withdrawn" });
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.set(id, {
      withdraw: onAbort,
      settle: (answer) => {
        const approved = answer === "approve";
        announce("submitted", approved ? "approved" : "denied");
        finish({
          approved,
          outcome: approved ? "approved" : "denied",
          checker: { type: "local_developer", id: "local" },
          approvalId: id,
        });
      },
    });
    announce("open");
  });
}
