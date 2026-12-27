/**
 * Approval channels a self-hosted app builds on its own store: the same maker-checker rules the
 * Veryfront channel applies, with the store reached through two callbacks.
 *
 * A gated call is refused, and nobody is asked, when the policy names nobody, when every named
 * approver is the person who started the run or a maker of the change, or when the policy asks for
 * something the channel cannot check (a quorum above 1). An approval is accepted only from a
 * named approver who is neither the requester nor a maker. Anything else, including an adapter
 * that throws or never answers, refuses the call.
 */
import { INVALID_ARGUMENT, PERMISSION_DENIED } from "#veryfront/errors";
import { agentLogger } from "#veryfront/utils/logger/index.ts";
import { buildInputRequestLifecycleDataEvent } from "#veryfront/agent/input/request-lifecycle.ts";
import { markLocalApprovalGate } from "./approval-start-gate.ts";
import { fillToolApprovalSummary } from "./approval-summary.ts";
import type {
  ApproverTarget,
  ToolApprovalDecision,
  ToolApprovalGate,
  ToolApprovalRequest,
} from "./approval.ts";

/** Who asked for a gated call, who answers it, and who wrote the change it runs. */
export interface FourEyesParties {
  /** The person who started the run. A missing or blank requester refuses every answer. */
  requester: string | undefined;
  /** The person answering. */
  responder: string;
  /** People who wrote or proposed what the call does; none of them may approve it. */
  makers?: readonly string[];
}

/** How identities compare: case-insensitive, ignoring surrounding white space. */
export function normalizeApprovalIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Refuse an answer from the person who started the run or from any maker. Identities compare
 * case-insensitively. Throws `PERMISSION_DENIED` when the answer must not count, including when the
 * requester or the responder is missing, since the rule cannot be checked without them.
 */
export function assertFourEyes(parties: FourEyesParties): void {
  const responder = normalizeApprovalIdentity(parties.responder);
  if (responder === undefined) {
    throw PERMISSION_DENIED.create({ detail: "An approval answer must name who gave it" });
  }
  const requester = normalizeApprovalIdentity(parties.requester);
  if (requester === undefined) {
    throw PERMISSION_DENIED.create({
      detail: "The approval names no requester, so nobody can be checked against it",
    });
  }
  if (responder === requester) {
    throw PERMISSION_DENIED.create({
      detail: "The person who started the run cannot approve its calls",
    });
  }
  for (const maker of parties.makers ?? []) {
    if (normalizeApprovalIdentity(maker) === responder) {
      throw PERMISSION_DENIED.create({
        detail: "A maker of the change cannot approve it",
      });
    }
  }
}

/** Whether `parties.responder` may approve, as {@link assertFourEyes} decides it. */
export function passesFourEyes(parties: FourEyesParties): boolean {
  try {
    assertFourEyes(parties);
    return true;
  } catch {
    return false;
  }
}

/** One gated call, handed to the app's store to ask the people who may approve it. */
export interface CallbackApprovalTicket {
  /** The call as the runtime asked for it. */
  request: Omit<ToolApprovalRequest, "publishDataEvent">;
  /**
   * The identities allowed to approve, requester and makers already left out. Trimmed and in lower
   * case, so look them up case-insensitively.
   */
  approvers: readonly string[];
  /** The person who started the run, trimmed and in lower case. */
  requester: string;
  /** People who may not approve the call besides the requester. */
  makers: readonly string[];
  /** When the call stops waiting. */
  expiresAt: Date;
}

/** One answer the app's store read back. */
export interface CallbackApprovalAnswer {
  /** Whether the responder approved the call. Anything but `true` refuses it. */
  approved: boolean;
  /** Who answered. An approval counts only from one of the ticket's `approvers`; anyone may deny. */
  responder: string;
  /** A note the model may read when the call is refused. */
  comment?: string;
  /** When the responder last signed in; needed when the policy sets `stepUpSeconds`. A future time is refused. */
  signedInAt?: Date;
}

/** The store behind a callback approval gate. */
export interface CallbackApprovalGateOptions {
  /** The person who started the run. Without one every call is refused. */
  requester: string;
  /** People who wrote or proposed what the calls do; none of them may approve. */
  makers?: readonly string[];
  /**
   * The identities a policy's approvers stand for. Defaults to the ids of its `user()` entries;
   * resolve `role()` and `list()` entries here. Nobody resolved refuses the call.
   */
  resolveApprovers?: (
    approvers: readonly ApproverTarget[],
    request: Omit<ToolApprovalRequest, "publishDataEvent">,
  ) => readonly string[] | Promise<readonly string[]>;
  /** Record the call and ask its approvers. Returns the id `wait` reads it back by. */
  open: (ticket: CallbackApprovalTicket, signal: AbortSignal) => Promise<string> | string;
  /**
   * Resolve once someone answers the call `open` recorded. The first answer is final: an approval
   * from anyone but one of the ticket's `approvers` refuses the call, so keep those out of the store.
   */
  wait: (id: string, signal: AbortSignal) => Promise<CallbackApprovalAnswer>;
  /** Told when a call stops waiting without an answer, so the store can close it. Errors are ignored. */
  close?: (id: string, outcome: "expired" | "withdrawn") => Promise<void> | void;
  /**
   * The run the calls belong to. With it, each call is announced on its stream as an input request
   * (opened, then decided, expired or withdrawn), the same event Veryfront approvals send, so the
   * chat shows that the call waits and how it settled.
   */
  run?: { runId: string; threadId?: string };
}

/** How long a call waits when its policy names no expiry. */
const DEFAULT_EXPIRES_IN_SECONDS = 30 * 60;
/** Never wait past what the platform allows (7 days). */
const MAX_EXPIRES_IN_SECONDS = 7 * 24 * 60 * 60;

/** How far ahead of this server's clock a sign-in may be before it counts as a future time. */
const MAX_CLOCK_SKEW_MS = 60_000;

const EXPIRED: unique symbol = Symbol("expired");
const WITHDRAWN: unique symbol = Symbol("withdrawn");

function outcomeOf(sentinel: typeof EXPIRED | typeof WITHDRAWN): "expired" | "withdrawn" {
  return sentinel === EXPIRED ? "expired" : "withdrawn";
}

function refuse(reason: string): ToolApprovalDecision {
  return { approved: false, outcome: "denied", reason };
}

function userApprovers(approvers: readonly ApproverTarget[]): string[] {
  const ids: string[] = [];
  for (const target of approvers) {
    if (target.kind === "user") ids.push(target.userId);
  }
  return ids;
}

/** The distinct approvers who may answer: resolved, normalized, requester and makers removed. */
function eligibleApprovers(
  resolved: readonly unknown[],
  requester: string,
  makers: readonly string[],
): string[] {
  const excluded = new Set<string>([requester]);
  for (const maker of makers) {
    const normalized = normalizeApprovalIdentity(maker);
    if (normalized !== undefined) excluded.add(normalized);
  }
  const eligible = new Set<string>();
  for (const value of resolved) {
    const normalized = normalizeApprovalIdentity(value);
    if (normalized !== undefined && !excluded.has(normalized)) eligible.add(normalized);
  }
  return [...eligible];
}

/**
 * Create an approval channel backed by the app's own store. `open` records a gated call and asks
 * its approvers; `wait` resolves with the answer. The gate refuses the call unless a named approver
 * other than the requester and the makers approved it in time. To keep the calls on a workflow store
 * instead, use `createWorkflowApprovalGate` from `veryfront/workflow`.
 */
export function createCallbackApprovalGate(options: CallbackApprovalGateOptions): ToolApprovalGate {
  const { open, wait, close, resolveApprovers } = options;
  if (typeof open !== "function" || typeof wait !== "function") {
    throw INVALID_ARGUMENT.create({ detail: "A callback approval gate needs `open` and `wait`" });
  }
  const requester = normalizeApprovalIdentity(options.requester);
  const makers = [...(options.makers ?? [])];

  return markLocalApprovalGate(async (request, signal) => {
    if (requester === undefined) {
      return refuse("the run names no requester, so nobody can be checked against it.");
    }
    const policy = request.policy;
    if (policy.approvers === undefined || policy.approvers.length === 0) {
      return refuse("the tool names no approvers.");
    }
    if ((policy.quorum ?? 1) > 1) {
      return refuse("this approval channel takes one approver per call, not a quorum.");
    }
    const { publishDataEvent: _publish, ...call } = request;

    // The wait starts now: every callback below, including resolving approvers, races expiry and
    // cancellation, so an adapter that never settles cannot hold the run.
    const seconds = Math.min(
      policy.expiresInSeconds ?? DEFAULT_EXPIRES_IN_SECONDS,
      MAX_EXPIRES_IN_SECONDS,
    );
    const expiresAt = new Date(Date.now() + seconds * 1000);
    if (signal?.aborted) return { approved: false, outcome: "withdrawn" };
    const lifetime = new AbortController();
    const onAbort = () => lifetime.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    let id: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The chat keys the request by its own UUID; the store's id stays with the store.
    const announce = announcer(options.run, request, crypto.randomUUID(), expiresAt);
    try {
      // Sentinels the store cannot return by accident, unlike a string id.
      const deadline = new Promise<typeof EXPIRED>((resolve) => {
        timer = setTimeout(() => resolve(EXPIRED), seconds * 1000);
      });
      const withdrawn = new Promise<typeof WITHDRAWN>((resolve) => {
        if (lifetime.signal.aborted) resolve(WITHDRAWN);
        lifetime.signal.addEventListener("abort", () => resolve(WITHDRAWN), { once: true });
      });
      const bounded = <T>(run: () => T | Promise<T>) => {
        const settled = Promise.resolve().then(run);
        // A losing branch must never surface as an unhandled rejection.
        settled.catch(() => undefined);
        return { settled, race: Promise.race([settled, deadline, withdrawn]) };
      };

      let resolved: unknown;
      try {
        const resolving = bounded(() =>
          resolveApprovers
            ? resolveApprovers(policy.approvers!, call)
            : userApprovers(policy.approvers!)
        );
        resolved = await resolving.race;
      } catch (error) {
        logGateFailure("resolve approvers", request, error);
        return refuse("the approvers the tool names could not be resolved.");
      }
      if (resolved === EXPIRED || resolved === WITHDRAWN) {
        return { approved: false, outcome: outcomeOf(resolved) };
      }
      const approvers = Array.isArray(resolved)
        ? eligibleApprovers(resolved, requester, makers)
        : [];
      if (approvers.length === 0) {
        return refuse("nobody the tool names may approve it.");
      }

      const ticket: CallbackApprovalTicket = {
        request: call,
        approvers,
        requester,
        makers,
        expiresAt,
      };
      const opening = bounded(() => open(ticket, lifetime.signal));
      const opened = await opening.race;
      if (opened === EXPIRED || opened === WITHDRAWN) {
        const outcome = outcomeOf(opened);
        // The store may still record the call after the gate stopped waiting: close it then.
        void opening.settled.then((late) => {
          if (typeof late === "string" && late.length > 0) {
            closeQuietly(close, late, outcome, request);
          }
        }, () => undefined);
        return { approved: false, outcome };
      }
      if (typeof opened !== "string" || opened.length === 0) {
        return refuse("the approval channel did not record the call.");
      }
      id = opened;
      announce("open");
      const answer = await bounded(() => wait(opened, lifetime.signal)).race;
      if (answer === EXPIRED || answer === WITHDRAWN) {
        const outcome = outcomeOf(answer);
        closeQuietly(close, id, outcome, request);
        announce(outcome === "expired" ? "expired" : "cancelled");
        return { approved: false, outcome, approvalId: id };
      }
      const decision = judgeAnswer(answer, { requester, makers, approvers, policy, id });
      announce("submitted", decision.approved ? "approved" : "denied");
      return decision;
    } catch (error) {
      logGateFailure("ask for approval", request, error);
      if (id !== undefined) {
        closeQuietly(close, id, "withdrawn", request);
        announce("cancelled");
      }
      return refuse("the approval channel failed.");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      lifetime.abort();
    }
  });
}

function judgeAnswer(
  answer: unknown,
  context: {
    requester: string;
    makers: readonly string[];
    approvers: readonly string[];
    policy: ToolApprovalRequest["policy"];
    id: string;
  },
): ToolApprovalDecision {
  if (answer === null || typeof answer !== "object") {
    return refuse("the approval channel gave no valid answer.");
  }
  const { approved, responder, comment, signedInAt } = answer as Partial<CallbackApprovalAnswer>;
  const note = typeof comment === "string" && comment.length > 0 ? { comment } : {};
  const who = normalizeApprovalIdentity(responder);
  if (approved !== true) {
    return {
      approved: false,
      outcome: "denied",
      approvalId: context.id,
      ...(who ? { checker: { type: "user", id: who } } : {}),
      ...note,
    };
  }
  if (who === undefined || !context.approvers.includes(who)) {
    return refuse("the answer did not come from an approver the tool names.");
  }
  if (!passesFourEyes({ requester: context.requester, responder: who, makers: context.makers })) {
    return refuse("the person who started the run or wrote the change cannot approve it.");
  }
  const stepUp = context.policy.stepUpSeconds;
  if (stepUp !== undefined) {
    const at = signedInAt instanceof Date ? signedInAt.getTime() : Number.NaN;
    const age = Date.now() - at;
    if (!Number.isFinite(age) || age > stepUp * 1000 || age < -MAX_CLOCK_SKEW_MS) {
      return refuse("the approver did not sign in recently enough.");
    }
  }
  return {
    approved: true,
    outcome: "approved",
    approvalId: context.id,
    checker: { type: "user", id: who },
    ...note,
  };
}

/** Tell the store a call stopped waiting. Never awaited: a store that hangs cannot hold the run. */
function closeQuietly(
  close: CallbackApprovalGateOptions["close"],
  id: string,
  outcome: "expired" | "withdrawn",
  request: ToolApprovalRequest,
): void {
  if (!close) return;
  void Promise.resolve()
    .then(() => close(id, outcome))
    .catch((error) => logGateFailure("close the approval", request, error));
}

/** The decision form a Veryfront approval carries, so the chat reads the request as an approval card. */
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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type AnnouncedStatus = "open" | "submitted" | "cancelled" | "expired";

/**
 * Announces one call's input request on its stream. Best effort: a stream that cannot take the
 * event never changes the decision. Without a run or a stream it announces nothing.
 */
function announcer(
  run: CallbackApprovalGateOptions["run"],
  request: ToolApprovalRequest,
  id: string,
  expiresAt: Date,
): (status: AnnouncedStatus, decision?: "approved" | "denied") => void {
  const publish = request.publishDataEvent;
  if (!run || typeof run.runId !== "string" || run.runId.length === 0 || !publish) {
    return () => {};
  }
  const threadId = run.threadId?.toLowerCase();
  const conversationId = threadId && UUID.test(threadId) ? threadId : crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const title = fillToolApprovalSummary(request.policy.summary, request.input) ??
    `Approve ${request.toolTitle ?? request.toolName}`;
  return (status, decision) => {
    const now = new Date().toISOString();
    try {
      void Promise.resolve(publish(buildInputRequestLifecycleDataEvent({
        action: status === "open" ? "created" : "updated",
        inputRequest: {
          id,
          conversationId,
          runId: run.runId,
          ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
          kind: "form",
          status,
          requestedResponderType: "human",
          title,
          description: null,
          fields: DECISION_FIELDS,
          recommendations: null,
          metadata: decision ? { decision } : null,
          createdAt,
          expiresAt: expiresAt.toISOString(),
          submittedAt: status === "submitted" ? now : null,
          cancelledAt: status === "cancelled" ? now : null,
          expiredAt: status === "expired" ? now : null,
          latestResponse: null,
        },
      }))).catch(() => undefined);
    } catch (error) {
      // Best effort, as for Veryfront approvals: the decision stands either way.
      agentLogger.warn("Could not announce the tool approval on the call's stream", {
        toolName: request.toolName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
}

function logGateFailure(step: string, request: ToolApprovalRequest, error: unknown): void {
  agentLogger.warn(`Could not ${step}; the gated call is refused`, {
    toolName: request.toolName,
    error: error instanceof Error ? error.message : String(error),
  });
}
