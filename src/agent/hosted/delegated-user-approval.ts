/**
 * A delegated change that may wait on the person's approval card.
 *
 * The API answers `approval-required` and shows the person a card for the
 * exact request. `callWithApproval` then reads the run's approval status route
 * until the person decides, the card lapses or the action settles, and maps
 * the outcome to what the model sees. It never treats chat text as an approval.
 *
 * The long-running tool names and their caps for the run's stream watchdog
 * live here too, since the wait is what makes those tools long-running.
 *
 * @module agent/hosted/delegated-user-approval
 */

import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import type { ToolExecutionContext } from "#veryfront/tool";
import { createToolApprovalRefusal, type ToolApprovalRefusal } from "#veryfront/tool/approval.ts";
import { DELEGATED_APPROVAL_PARK_DATA_EVENT_NAME } from "#veryfront/agent/ag-ui/native-run-events.ts";

import {
  APPROVAL_EXECUTION_WAIT_MS as APPROVAL_EXECUTION_WAIT_ALLOWANCE_MS,
  APPROVAL_WAIT_GRACE_MS,
  APPROVAL_WAIT_MAX_MS,
} from "./approval-wait-budget.ts";
import { delegatedResponseStatus, isToolCallIdHeaderValue } from "./delegated-user-credential.ts";
import {
  forbiddenWriteFailure,
  getJson,
  type HostedDelegatedUserApi,
  ownValue,
  readAppliedBody,
  readRefusalProblem,
  refusalSummary,
  sendWrite,
  statusWriteFailure,
  toolCallIdempotencyKey,
  writeFailure,
} from "./delegated-user-http.ts";

/**
 * The API's own card lifetime, used when it names no expiry. The wait never
 * runs past this long after the card opened, whatever `expires_at` says, so
 * the run's tool deadline below stays bounded.
 */
const APPROVAL_DEFAULT_DECISION_MS = APPROVAL_WAIT_MAX_MS;
/** Reads past the card's expiry, so the API can write `expired` on read and clocks may differ. */
const APPROVAL_EXPIRY_GRACE_MS = APPROVAL_WAIT_GRACE_MS;
/**
 * Once the person approved, the action runs. The API reports an execution it
 * never recorded as `unknown` after 5 minutes, so the wait ends after that.
 */
const APPROVAL_EXECUTION_WAIT_MS = APPROVAL_EXECUTION_WAIT_ALLOWANCE_MS;
/** Room for the create request and the last status read around the wait. */
const APPROVAL_REQUEST_ALLOWANCE_MS = 2 * 60_000;

/**
 * Absolute tool-running cap for a tool that waits on an approval card: the
 * card's longest life, the read grace, the post-approval execution allowance
 * and room for the requests. The tool ends its own wait before this; the
 * cap is the run's backstop under strict stream lifecycle deadlines, where
 * the general tool cap (5 minutes by default) would end the run, and cancel
 * the card, while the person is still deciding.
 */
export const HOSTED_DELEGATED_USER_APPROVAL_TOOL_RUNNING_TIMEOUT_MS = APPROVAL_DEFAULT_DECISION_MS +
  APPROVAL_EXPIRY_GRACE_MS + APPROVAL_EXECUTION_WAIT_MS + APPROVAL_REQUEST_ALLOWANCE_MS;

/**
 * Waits up to the card's expiry, so the run's tool deadline must allow it.
 * Hosted runs offer each platform tool under its bare name and its
 * `veryfront__` name (the only one left when a project tool takes the bare
 * name), so both are listed.
 */
export const HOSTED_DELEGATED_USER_LONG_RUNNING_TOOL_NAMES = [
  "user_agent_create",
  "veryfront__user_agent_create",
  "user_deployment_promote",
  "veryfront__user_deployment_promote",
  "user_eval_run",
  "veryfront__user_eval_run",
  "user_eval_schedule_create",
  "veryfront__user_eval_schedule_create",
  "user_account_invite",
  "veryfront__user_account_invite",
  "user_agent_share",
  "veryfront__user_agent_share",
  "user_agent_audience_update",
  "veryfront__user_agent_audience_update",
  "user_agent_unshare",
  "veryfront__user_agent_unshare",
  "user_account_member_role_update",
  "veryfront__user_account_member_role_update",
  "user_account_member_remove",
  "veryfront__user_account_member_remove",
  "user_account_seats_reduce",
  "veryfront__user_account_seats_reduce",
  "user_account_budget_update",
  "veryfront__user_account_budget_update",
  "user_account_api_key_create",
  "veryfront__user_account_api_key_create",
  "user_account_api_key_revoke",
  "veryfront__user_account_api_key_revoke",
] as const;

/** Per-tool absolute caps for the run's stream watchdog, one per offered name. */
export const HOSTED_DELEGATED_USER_TOOL_RUNNING_TIMEOUT_MS_BY_TOOL_NAME: Readonly<
  Record<string, number>
> = Object.freeze(
  Object.fromEntries(
    HOSTED_DELEGATED_USER_LONG_RUNNING_TOOL_NAMES.map((name) => [
      name,
      HOSTED_DELEGATED_USER_APPROVAL_TOOL_RUNNING_TIMEOUT_MS,
    ]),
  ),
);

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The problem slug of a delegated call that waits for the person's approval. */
export const APPROVAL_REQUIRED_SLUG = "approval-required";

/**
 * The `wait` an `approval-required` answer names for a run nobody watches: an
 * unattended run's card waits hours, so the run parks on it instead of
 * holding the call open (`delegated_user_approval_park`).
 */
const APPROVAL_PARK_WAIT = "park";
/** The control plane's bound on the tool call id a park names. */
const APPROVAL_PARK_TOOL_CALL_ID_MAX_LENGTH = 128;

/**
 * Ask the control plane to park the run on this call's approval card. It
 * parks the run, stops this turn (cancel reason `delegated_approval_park`),
 * and resumes the run with where the approval stands as this call's result
 * once the card settles. Without a run event channel or a call id the park
 * cannot be named, so the call just waits, as an attended one does.
 */
async function announceApprovalPark(
  context: ToolExecutionContext | undefined,
  approvalId: string,
): Promise<void> {
  const toolCallId = context?.toolCallId;
  if (
    typeof context?.publishDataEvent !== "function" || typeof toolCallId !== "string" ||
    toolCallId.length === 0 || toolCallId.length > APPROVAL_PARK_TOOL_CALL_ID_MAX_LENGTH
  ) return;
  const value = { approval_id: approvalId, tool_call_id: toolCallId };
  await context.publishDataEvent({
    type: DELEGATED_APPROVAL_PARK_DATA_EVENT_NAME,
    name: DELEGATED_APPROVAL_PARK_DATA_EVENT_NAME,
    data: value,
    value,
  });
}

/** The first status read follows the card's opening by this long, and each wait doubles to the cap. */
const APPROVAL_POLL_FIRST_MS = 1_000;
const APPROVAL_POLL_MAX_MS = 10_000;
/** After a 429, the next read waits this long. */
const APPROVAL_POLL_RATE_LIMITED_MS = 30_000;

/** Statuses after which the approval changes no more. */
const APPROVAL_FINAL_STATUSES: ReadonlySet<string> = new Set([
  "denied",
  "expired",
  "executed",
  "failed",
  "unknown",
]);
/** Statuses of an approval the person gave, whose action runs or is about to. */
const APPROVAL_APPROVED_STATUSES: ReadonlySet<string> = new Set(["approved", "executing"]);

/** How the wait for an approval ended. */
export type DelegatedApprovalOutcome =
  | { status: "denied" | "expired" | "executed" | "failed" | "unknown"; result: unknown }
  /** The status route stopped answering for this run: the outcome is not known. */
  | { status: "lost"; approved: boolean }
  /**
   * The wait ran out while the action had been approved, or the card's state never settled.
   * `runEnding`: it ended early, at `endsByMs`, because the run itself is about to stop.
   */
  | { status: "timed_out"; approved: boolean; runEnding?: true };

/**
 * How the wait for an approval ended when the caller sends the approved request itself
 * (`stopWhenApproved`): it also ends once the person approved (`approved`), or once another call
 * already claimed and sent it (`executing`).
 */
export type DelegatedApprovalClaimOutcome =
  | DelegatedApprovalOutcome
  | { status: "approved" | "executing" };

/** Options of {@link waitForDelegatedApproval}. */
export type DelegatedApprovalWaitOptions = {
  /**
   * End the wait as soon as the person approved, rather than when the API ran the approved
   * request: the caller sends it itself. A delegated request's approval runs nothing at decision
   * time, so its broker claims it by sending the same request again.
   */
  stopWhenApproved?: true;
  /**
   * End the wait by this instant (epoch milliseconds) whatever the card says, because the run
   * stops soon after: the wait then ends `timed_out` with `runEnding`.
   */
  endsByMs?: number;
};

/** An ISO instant as epoch milliseconds, or undefined for anything else. */
export function parseInstantMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Clock and timer of the approval wait. Tests replace them. */
export type DelegatedApprovalClock = {
  now: () => number;
  sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
};

/**
 * One read of an approval's status route: its HTTP status and JSON body, or
 * undefined for a read that failed. A failed read is tried again.
 */
export type DelegatedApprovalStatusRead = (
  abortSignal: AbortSignal | undefined,
) => Promise<{ status: number; body: unknown } | undefined>;

/**
 * Read an approval's status route until the approval settles, the card
 * lapses or the wait runs out. Reads back off from 1 to 10 seconds, wait 30
 * seconds after a 429, and stop at once when the call is cancelled.
 *
 * Shared by the built-in agent's delegated grant and a customer agent's
 * managed executor broker: each reads its own status route with its own
 * credentials, and both wait the same way.
 */
export function waitForDelegatedApproval(
  read: DelegatedApprovalStatusRead,
  expiresAtMs: number | undefined,
  abortSignal: AbortSignal | undefined,
  clock: DelegatedApprovalClock,
  options?: DelegatedApprovalWaitOptions & { stopWhenApproved?: never },
): Promise<DelegatedApprovalOutcome>;
export function waitForDelegatedApproval(
  read: DelegatedApprovalStatusRead,
  expiresAtMs: number | undefined,
  abortSignal: AbortSignal | undefined,
  clock: DelegatedApprovalClock,
  options: DelegatedApprovalWaitOptions,
): Promise<DelegatedApprovalClaimOutcome>;
export async function waitForDelegatedApproval(
  read: DelegatedApprovalStatusRead,
  expiresAtMs: number | undefined,
  abortSignal: AbortSignal | undefined,
  clock: DelegatedApprovalClock,
  options?: DelegatedApprovalWaitOptions,
): Promise<DelegatedApprovalClaimOutcome> {
  // A card never keeps the wait past the API's own lifetime, so the tool ends
  // before the run's tool cap above.
  const latestDecisionEndsAtMs = clock.now() + APPROVAL_DEFAULT_DECISION_MS;
  let decisionEndsAtMs = capDecisionEnd(expiresAtMs, latestDecisionEndsAtMs);
  let approvedAtMs: number | undefined;
  const endsByMs = options?.endsByMs !== undefined && Number.isFinite(options.endsByMs)
    ? options.endsByMs
    : Infinity;
  const runEnding = () => ({
    status: "timed_out" as const,
    approved: approvedAtMs !== undefined,
    runEnding: true as const,
  });
  // A run about to stop starts no read it could not finish before it stops.
  if (endsByMs <= clock.now()) return runEnding();
  let delayMs = Math.min(APPROVAL_POLL_FIRST_MS, Math.max(1, endsByMs - clock.now()));
  for (;;) {
    await clock.sleep(delayMs, abortSignal);
    delayMs = Math.min(delayMs * 2, APPROVAL_POLL_MAX_MS);
    const answer = await readApprovalBefore(read, abortSignal, endsByMs, clock);
    if (answer === RUN_ENDING) return runEnding();
    const step = classifyApprovalRead(answer, options?.stopWhenApproved === true);
    switch (step.kind) {
      case "settled":
        return step.outcome;
      case "lost":
        return { status: "lost", approved: approvedAtMs !== undefined };
      case "rate_limited":
        delayMs = APPROVAL_POLL_RATE_LIMITED_MS;
        break;
      case "open":
        approvedAtMs ??= step.approved ? clock.now() : undefined;
        decisionEndsAtMs = capDecisionEnd(
          step.expiresAtMs ?? decisionEndsAtMs,
          latestDecisionEndsAtMs,
        );
        break;
      case "retry":
        break;
    }
    const now = clock.now();
    const ownEndAtMs = approvalWaitEndsAtMs(approvedAtMs, decisionEndsAtMs);
    const waitEndsAtMs = Math.min(ownEndAtMs, endsByMs);
    if (now >= waitEndsAtMs) {
      return {
        status: "timed_out",
        approved: approvedAtMs !== undefined,
        ...(endsByMs < ownEndAtMs ? { runEnding: true as const } : {}),
      };
    }
    delayMs = Math.min(delayMs, Math.max(1, waitEndsAtMs - now));
  }
}

/** The card's own end, never past the API's longest card. */
function capDecisionEnd(expiresAtMs: number | undefined, latestMs: number): number {
  return expiresAtMs === undefined ? latestMs : Math.min(expiresAtMs, latestMs);
}

/** Once approved, the execution allowance runs from the approval, not the card's expiry. */
function approvalWaitEndsAtMs(approvedAtMs: number | undefined, decisionEndsAtMs: number): number {
  return approvedAtMs === undefined
    ? decisionEndsAtMs + APPROVAL_EXPIRY_GRACE_MS
    : approvedAtMs + APPROVAL_EXECUTION_WAIT_MS;
}

const RUN_ENDING: unique symbol = Symbol("run ending");

/**
 * One status read that ends by `endsByMs`, the run's own reporting deadline: a read still
 * pending then is cancelled, and one is not started past it.
 */
async function readApprovalBefore(
  read: DelegatedApprovalStatusRead,
  abortSignal: AbortSignal | undefined,
  endsByMs: number,
  clock: DelegatedApprovalClock,
): Promise<{ status: number; body: unknown } | undefined | typeof RUN_ENDING> {
  if (!Number.isFinite(endsByMs)) return await readApprovalOnce(read, abortSignal);
  const leftMs = endsByMs - clock.now();
  if (leftMs <= 0) return RUN_ENDING;
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException("The run is about to stop", "TimeoutError")),
    leftMs,
  );
  try {
    const answer = await readApprovalOnce(
      read,
      abortSignal ? AbortSignal.any([abortSignal, deadline.signal]) : deadline.signal,
    );
    return deadline.signal.aborted && !abortSignal?.aborted ? RUN_ENDING : answer;
  } catch (error) {
    if (deadline.signal.aborted && !abortSignal?.aborted) return RUN_ENDING;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** One status read; a read that failed is tried again, unless the wait was cancelled. */
async function readApprovalOnce(
  read: DelegatedApprovalStatusRead,
  abortSignal: AbortSignal | undefined,
): Promise<{ status: number; body: unknown } | undefined> {
  try {
    return await read(abortSignal);
  } catch (error) {
    if (abortSignal?.aborted) throw error;
    return undefined;
  }
}

/** What one status read says about the wait. */
type ApprovalReadStep =
  | { kind: "settled"; outcome: DelegatedApprovalClaimOutcome }
  | { kind: "open"; approved: boolean; expiresAtMs: number | undefined }
  | { kind: "rate_limited" }
  /** The grant ended, lost approvals.read, or the approval is not this run's. */
  | { kind: "lost" }
  | { kind: "retry" };

function classifyApprovalRead(
  answer: { status: number; body: unknown } | undefined,
  stopWhenApproved: boolean,
): ApprovalReadStep {
  if (answer === undefined) return { kind: "retry" };
  if (answer.status === 429) return { kind: "rate_limited" };
  if (answer.status >= 400 && answer.status <= 499) return { kind: "lost" };
  if (answer.status < 200 || answer.status > 299) return { kind: "retry" };
  const status = ownValue(answer.body, "status");
  if (typeof status === "string" && APPROVAL_FINAL_STATUSES.has(status)) {
    return {
      kind: "settled",
      outcome: {
        status: status as "denied" | "expired" | "executed" | "failed" | "unknown",
        result: ownValue(answer.body, "result"),
      },
    };
  }
  if (stopWhenApproved && (status === "approved" || status === "executing")) {
    return { kind: "settled", outcome: { status } };
  }
  return {
    kind: "open",
    approved: typeof status === "string" && APPROVAL_APPROVED_STATUSES.has(status),
    expiresAtMs: parseInstantMs(ownValue(answer.body, "expires_at")),
  };
}

/** A change the API may hold for the person's approval card. */
export type DelegatedApprovalRequest =
  | {
    method: "POST" | "PATCH" | "PUT";
    /** The fixed API path, built from validated input. */
    path: string;
    /** Exactly the keys the API's guard for the capability admits. */
    body: Record<string, unknown>;
  }
  | {
    /** A removal sends no body: the API opens no card for a `DELETE` that has one. */
    method: "DELETE";
    /** The fixed API path, with any query the API's guard requires. */
    path: string;
    body?: undefined;
  };

/**
 * How one action is named in what the model sees. With `target`
 * `the agent "a" in project p`, `action` `creating the agent "a" in project p`
 * and `done` `created`, a denial reads "The person denied creating the agent
 * "a" in project p. Nothing was created." followed by `noRetry`.
 */
export type DelegatedApprovalDescription<Executed> = {
  /** What the action changes, as a noun phrase. */
  target: string;
  /** The action, as a gerund phrase. */
  action: string;
  /** The action's past participle, as in "Nothing was {done}". */
  done: string;
  /** Follows every outcome that is not known: what to check before trying again. */
  checkFirst: string;
  /** Follows a denial or an expiry: do not ask again or go around the card. */
  noRetry: string;
  /**
   * The result of an action that ran, from the API's JSON body. `approved`
   * is false when the API ran it without a card.
   */
  executed: (body: unknown, approved: boolean) => Executed;
  /**
   * What the model is told when the approved action answered with a success the
   * API counts as failed, from its JSON body: it ran and did not do what was
   * asked. Undefined says only that no success was recorded.
   */
  unsuccessful?: (body: unknown) => string | undefined;
  /**
   * What the model is told when the API refuses the request (a 4xx other than
   * the approval itself) before a card opens or when the approved action
   * runs, from the refusal's status and problem `slug`. Undefined keeps the
   * plain refusal, which carries the API's short reason (`problemSummary`).
   * Never echo the API body.
   */
  refused?: (refusal: { status: number; slug: string | undefined; approved: boolean }) =>
    | string
    | undefined;
};

/** The call the request belongs to. */
export type DelegatedApprovalCall = {
  context: ToolExecutionContext | undefined;
  clock: DelegatedApprovalClock;
  /** The name the call was made under, which a refusal names. */
  toolName: string;
};

/** A bounded quotation of the person’s own words, appended only to a refusal. */
export function denialComment(result: unknown): string {
  const comment = ownValue(result, "comment");
  if (typeof comment !== "string" || !comment.trim()) return "";
  const points = Array.from(comment.trim());
  const quoted = points.length > 120 ? `${points.slice(0, 119).join("")}…` : points.join("");
  return ` Person’s comment: ${JSON.stringify(quoted)}`;
}

/** What the model sees once the approval settled, timed out or could no longer be read. */
function approvalOutcome<Executed>(
  outcome: DelegatedApprovalOutcome,
  describe: DelegatedApprovalDescription<Executed>,
  toolName: string,
): Executed | ToolApprovalRefusal {
  const { target, action, done } = describe;
  const checkFirstFailure = (reason: string) => new Error(`${reason} ${describe.checkFirst}`);
  if (outcome.status === "denied") {
    const refusal = createToolApprovalRefusal(toolName, "denied");
    return {
      ...refusal,
      message: `The person denied ${action}. Nothing was ${done}. ${describe.noRetry}${
        denialComment(outcome.result)
      }`,
    };
  }
  if (outcome.status === "expired") {
    const refusal = createToolApprovalRefusal(toolName, "expired");
    return {
      ...refusal,
      message:
        `The approval for ${target} expired before the person decided. Nothing was ${done}. ${describe.noRetry}`,
    };
  }
  if (outcome.status === "executed" || outcome.status === "failed") {
    const httpStatus = ownValue(outcome.result, "http_status");
    if (
      outcome.status === "executed" && typeof httpStatus === "number" && httpStatus >= 200 &&
      httpStatus <= 299
    ) {
      return describe.executed(ownValue(outcome.result, "body"), true);
    }
    if (typeof httpStatus === "number" && httpStatus >= 400 && httpStatus <= 499) {
      const slug = ownValue(ownValue(outcome.result, "body"), "slug");
      const known = describe.refused?.({
        status: httpStatus,
        slug: typeof slug === "string" ? slug : undefined,
        approved: true,
      });
      if (known !== undefined) throw new Error(known);
      throw checkFirstFailure(
        `The person approved ${action}, but Veryfront refused it when it ran (${httpStatus}), so it was most likely not ${done}.${
          refusalSummary(httpStatus, ownValue(outcome.result, "body"))
        }`,
      );
    }
    const known = describe.unsuccessful?.(ownValue(outcome.result, "body"));
    if (known !== undefined) throw new Error(known);
    throw checkFirstFailure(
      `The person approved ${action}, but Veryfront did not record that it succeeded.`,
    );
  }
  if (outcome.status === "unknown") {
    throw checkFirstFailure(
      `The person approved ${action}, but Veryfront does not know whether it ran.`,
    );
  }
  if (outcome.status === "lost") {
    throw checkFirstFailure(
      `The agent can no longer follow the approval for ${target}${
        outcome.approved ? " after the person approved it" : ""
      }.`,
    );
  }
  if (outcome.status === "timed_out" && outcome.approved) {
    throw checkFirstFailure(`The person approved ${action}, but it did not finish in time.`);
  }
  throw checkFirstFailure(`The approval for ${target} did not settle in time.`);
}

/**
 * Make one change as the person. When the API asks the person to approve the
 * exact request on a card (`approval-required`), wait for the decision and the
 * action's result on the run's approval status route. A denial or an expiry
 * returns a `ToolApprovalRefusal`; an outcome that is not known throws an
 * error that tells the model to check before trying again. Any other refusal
 * is told plainly with the API's short reason (`problemSummary`), never the
 * rest of the API body.
 *
 * An unattended run is told `wait: "park"`: the call then names itself and
 * the approval in a `delegated_approval_park` run event, so the control plane
 * parks the run and resumes it with the outcome as this call's result.
 */
export async function callWithApproval<Executed>(
  api: HostedDelegatedUserApi,
  request: DelegatedApprovalRequest,
  describe: DelegatedApprovalDescription<Executed>,
  call: DelegatedApprovalCall,
): Promise<Executed | ToolApprovalRefusal> {
  const { context, clock, toolName } = call;
  const abortSignal = readSignal(context);
  const toolCallId = context?.toolCallId;
  // One Idempotency-Key per tool call and request, kept across the 401 retry and
  // sent again when the same tool call runs again, so the API replays the card it
  // opened instead of opening another.
  const response = await sendWrite(
    api,
    request.path,
    request.method,
    request.body,
    context,
    await toolCallIdempotencyKey(api.runId, context, `${request.method} ${request.path}`),
    // The header names the call; an id it cannot carry is left out, not refused.
    isToolCallIdHeaderValue(toolCallId) ? toolCallId : undefined,
  );
  const status = delegatedResponseStatus(response);
  if (status >= 200 && status <= 299) {
    // Veryfront ran it without a card.
    return describe.executed(await readAppliedBody(response, abortSignal), false);
  }
  if (status !== 403) {
    if (describe.refused === undefined || status < 400 || status > 499) {
      throw await writeFailure(response, abortSignal);
    }
    const refusal = await readRefusalProblem(response, abortSignal);
    const slug = ownValue(refusal, "slug");
    const known = describe.refused({
      status,
      slug: typeof slug === "string" ? slug : undefined,
      approved: false,
    });
    if (known !== undefined) throw new Error(known);
    throw statusWriteFailure(status, refusal);
  }
  const problem = await readRefusalProblem(response, abortSignal);
  const approvalId = ownValue(problem, "approval_id");
  if (
    ownValue(problem, "slug") !== APPROVAL_REQUIRED_SLUG || typeof approvalId !== "string" ||
    !UUID_PATTERN.test(approvalId)
  ) {
    const slug = ownValue(problem, "slug");
    const known = describe.refused?.({
      status,
      slug: typeof slug === "string" ? slug : undefined,
      approved: false,
    });
    if (known !== undefined) throw new Error(known);
    throw forbiddenWriteFailure(problem);
  }
  if (ownValue(problem, "wait") === APPROVAL_PARK_WAIT) {
    // The control plane stops this turn once it parks the run. Until then, and
    // if it does not park it, the call follows the card as an attended one does.
    await announceApprovalPark(context, approvalId);
  }
  const path = `/runs/${encodeURIComponent(api.runId)}/delegated-approvals/${
    encodeURIComponent(approvalId)
  }`;
  const outcome = await waitForDelegatedApproval(
    (signal) => getJson(api, path, signal),
    parseInstantMs(ownValue(problem, "expires_at")),
    abortSignal,
    clock,
  );
  return approvalOutcome(outcome, describe, toolName);
}
