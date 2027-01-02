/**
 * The managed executor broker's half of `context.asPerson`: it asks the Veryfront API to act for
 * the person, with credentials only the broker holds. A Veryfront action goes to
 * `POST /runs/{run_id}/delegated-actions`; a delegated request, a call to one of the account's
 * delegated audiences, goes to `POST /runs/{run_id}/delegated-requests`, where the API attaches the
 * person's token for the audience. Neither the token nor the broker credential reaches the tool.
 *
 * A sensitive Veryfront action or delegated request first opens the person's approval card, and the
 * broker waits for the decision on `GET /runs/{run_id}/delegated-actions/approvals/{approval_id}`.
 * An approved action runs in the API; an approved delegated request is sent again, once, by the
 * broker, and the API claims the approval right before it sends it.
 *
 * Registered only for an account-agent publication run the API bound to its person, on a broker
 * that holds its workload credential and records tool-call admissions. The capability is keyed by
 * the run's tool-call admission writer, so it exists only where admission receipts do.
 *
 * @module
 */
import {
  bindHostedPersonActionCapability,
  hasHostedPersonActionCapability,
} from "#veryfront/agent/hosted/person-action-capability.ts";
import { requireHostPrivateApiHttps } from "#veryfront/config/host-api-base.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { privateJsonParse, privateJsonStringify } from "#veryfront/security/private-json.ts";
import { defineSchema, getJsonValueSchema } from "#veryfront/schemas/index.ts";
import { readResponseBytesPrefix } from "#veryfront/utils/response-body.ts";
import {
  type AdmitExecutorToolCall,
  getCurrentToolCallAdmissionReceipt,
  getCurrentToolCallAdmissionSource,
  getToolCallAdmissionOwner,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import {
  type DelegatedRequestWireRequest,
  type HostedPersonAction,
  type HostedPersonActionOptions,
  PERSON_ACTION_MAX_REASON_LENGTH,
  PERSON_ACTION_MAX_RESULT_BYTES,
  type PersonActionOutcome,
} from "../hosted/project-person-action.ts";
import {
  APPROVAL_REQUIRED_SLUG,
  type DelegatedApprovalClaimOutcome,
  type DelegatedApprovalClock,
  type DelegatedApprovalOutcome,
  type DelegatedApprovalStatusRead,
  denialComment,
  parseInstantMs,
  UUID_PATTERN,
  waitForDelegatedApproval,
} from "../hosted/delegated-user-approval.ts";
import { ownValue } from "../hosted/delegated-user-http.ts";
import {
  approvalWaitEndsBy,
  type ApprovalWaitScope,
  approvalWaitWindowEnd,
} from "../hosted/approval-wait-budget.ts";
import { sleep } from "#veryfront/utils/sleep.ts";
import { brokerCredential, type ReadBrokerCredential } from "./runtime-admission-transport.ts";

/** The API's broker endpoint authenticates the broker by this header, beside the writer token. */
export const MANAGED_EXECUTOR_BROKER_CREDENTIAL_HEADER =
  "X-Veryfront-Managed-Executor-Broker-Credential";
/** Synchronous target routes answer within this; the API enforces its own limits as well. */
const PERSON_ACTION_TIMEOUT_MS = 60_000;
/** One read of an approval's status answers within this; a read that does not is tried again. */
const APPROVAL_READ_TIMEOUT_MS = 30_000;

const encode = encodeURIComponent;

const getAnswerSchema = defineSchema((v) =>
  v.object({
    status: v.number().int().min(100).max(599),
    body: getJsonValueSchema(),
  }).strict()
);
const getProblemSchema = defineSchema((v) => v.object({ detail: v.string() }).passthrough());
/** What `POST /runs/{run_id}/delegated-requests` answers once the audience answered. */
const getDelegatedAnswerSchema = defineSchema((v) =>
  v.object({
    status: v.number().int().min(100).max(599),
    headers: v.object({
      "content-type": v.string().optional(),
      "retry-after": v.string().optional(),
      etag: v.string().optional(),
    }).strict(),
    body: getJsonValueSchema(),
  }).strict()
);

/** The detail of the API's 404 for a run it does not know, unlike an absent route. */
const RUN_NOT_FOUND_DETAIL = "Run not found";

/** What the tool sees when the API does not serve delegated requests (its flag is off). */
export const DELEGATED_REQUESTS_NOT_ENABLED_REASON =
  "Downstream requests are not enabled: Veryfront does not serve delegated requests for this " +
  "account yet.";

function unavailable(reason: string): PersonActionOutcome {
  return { ok: false, code: "unavailable", reason };
}

function boundedReason(reason: string): string {
  return reason.length > PERSON_ACTION_MAX_REASON_LENGTH
    ? reason.slice(0, PERSON_ACTION_MAX_REASON_LENGTH)
    : reason;
}

function problemDetail(value: unknown): string | undefined {
  const problem = getProblemSchema().safeParse(value);
  return problem.success ? problem.data.detail : undefined;
}

function refusalReason(status: number, value: unknown): string {
  const detail = problemDetail(value);
  return boundedReason(
    detail
      ? `Veryfront refused to act for the person (${status}): ${detail}`
      : `Veryfront refused to act for the person (${status}).`,
  );
}

/** The answer's JSON body, or null when it has none or it is not JSON; undefined when too large. */
async function readAnswer(response: Response, signal: AbortSignal): Promise<unknown> {
  const content = await readResponseBytesPrefix(response, PERSON_ACTION_MAX_RESULT_BYTES, signal);
  if (content.truncated) return undefined;
  try {
    if (content.bytes.length > 0) {
      return privateJsonParse(new TextDecoder("utf-8", { fatal: true }).decode(content.bytes));
    }
  } catch {
    // Not JSON: no detail to read.
  }
  return null;
}

/** The endpoint's answer as the tool may see it: the route's status and body, or why not. */
async function readOutcome(response: Response, signal: AbortSignal): Promise<PersonActionOutcome> {
  const value = await readAnswer(response, signal);
  if (value === undefined) {
    return unavailable("The Veryfront API answer is too large for the tool.");
  }
  const status = response.status;
  // Busy or failing: worth another try later, unlike a refusal.
  if (status === 429 || status >= 500) {
    return {
      ok: false,
      code: "unavailable",
      status,
      reason: `Veryfront could not act for the person right now (${status}).`,
    };
  }
  if (status !== 200) {
    return { ok: false, code: "refused", status, reason: refusalReason(status, value) };
  }
  const answer = getAnswerSchema().safeParse(value);
  if (!answer.success) return unavailable("The Veryfront API answer was malformed.");
  return { ok: true, status: answer.data.status, body: answer.data.body };
}

/** An approval card a request opened, or still waits on: nothing was sent yet. */
type OpenedApproval = { approvalId: string; expiresAtMs: number | undefined };

/**
 * What the delegated-requests endpoint answered: the outcome the tool may see, or the approval
 * card a sensitive request opened instead of being sent.
 */
type DelegatedAnswer =
  | { kind: "outcome"; outcome: PersonActionOutcome }
  | { kind: "approval"; approval: OpenedApproval };

/**
 * The approval a sensitive delegated request opened: the API's own refusal (never the audience's
 * answer, which arrives as a 200) is the problem `approval-required` with the approval's id.
 */
function openedDelegatedApproval(status: number, value: unknown): OpenedApproval | undefined {
  if (status === 200) return undefined;
  const approvalId = ownValue(value, "approval_id");
  if (
    ownValue(value, "slug") !== APPROVAL_REQUIRED_SLUG ||
    typeof approvalId !== "string" || !UUID_PATTERN.test(approvalId)
  ) return undefined;
  return { approvalId, expiresAtMs: parseInstantMs(ownValue(value, "expires_at")) };
}

/**
 * The API's refusals of a sensitive request's approval, by the `reason` its problem names beside
 * the slug, and the status each answers. Each is a refusal, never tried again: waiting lifts none
 * of them, not even `approval_limit`, which answers 429 under the generic `rate-limit-exceeded`.
 */
const APPROVAL_REFUSAL_STATUS: Readonly<Record<string, number>> = Object.freeze({
  approval_denied: 403,
  approval_expired: 403,
  approval_consumed: 403,
  approval_mismatch: 409,
  approval_pending: 409,
  approval_limit: 429,
});

/** Whether the API's problem names an approval refusal its status answers. */
function isApprovalRefusal(status: number, value: unknown): boolean {
  const reason = ownValue(value, "reason");
  return typeof reason === "string" && Object.hasOwn(APPROVAL_REFUSAL_STATUS, reason) &&
    APPROVAL_REFUSAL_STATUS[reason] === status;
}

/**
 * The delegated-requests endpoint's answer as the tool may see it: the audience's status, allowed
 * headers and body, or why not, or the approval card it opened. A refusal carries the API's detail
 * and never the audience's own answer, which the API does not return.
 */
async function readDelegatedAnswer(
  response: Response,
  signal: AbortSignal,
): Promise<DelegatedAnswer> {
  const value = await readAnswer(response, signal);
  if (value === undefined) {
    return {
      kind: "outcome",
      outcome: unavailable("The Veryfront API answer is too large for the tool."),
    };
  }
  const approval = openedDelegatedApproval(response.status, value);
  if (approval) return { kind: "approval", approval };
  return { kind: "outcome", outcome: delegatedOutcome(response.status, value) };
}

function delegatedOutcome(status: number, value: unknown): PersonActionOutcome {
  const detail = problemDetail(value);
  const withDetail = (text: string) => boundedReason(detail ? `${text}: ${detail}` : `${text}.`);
  // Absent route: the API serves it only with downstream requests enabled. The one 404 the
  // served route answers itself is a run it does not know, which is a refusal.
  if (status === 404 && detail !== RUN_NOT_FOUND_DETAIL) {
    return {
      ok: false,
      code: "not_enabled",
      status,
      reason: DELEGATED_REQUESTS_NOT_ENABLED_REASON,
    };
  }
  // The audience or its authorization server failed or did not answer.
  if (status === 502 || status === 504) {
    return {
      ok: false,
      code: "unavailable",
      status,
      reason: withDetail(`Veryfront could not complete the delegated request (${status})`),
    };
  }
  if (isApprovalRefusal(status, value)) {
    return {
      ok: false,
      code: "refused",
      status,
      reason: withDetail(`Veryfront refused the delegated request (${status})`),
    };
  }
  // Busy or failing: worth another try later, unlike a refusal.
  if (status === 429 || status >= 500) {
    return {
      ok: false,
      code: "unavailable",
      status,
      reason: withDetail(`Veryfront could not send the delegated request right now (${status})`),
    };
  }
  if (status !== 200) {
    return {
      ok: false,
      code: "refused",
      status,
      reason: withDetail(`Veryfront refused the delegated request (${status})`),
    };
  }
  const answer = getDelegatedAnswerSchema().safeParse(value);
  if (!answer.success) return unavailable("The Veryfront API answer was malformed.");
  return {
    ok: true,
    status: answer.data.status,
    headers: answer.data.headers,
    body: answer.data.body,
  };
}

/**
 * The body `POST /runs/{run_id}/delegated-requests` takes, less the admission. The broker always
 * waits on the person's approval of a sensitive scope (`await_approval`); on a read or write scope
 * the API ignores it.
 */
function delegatedRequestBody(request: DelegatedRequestWireRequest) {
  return {
    audience: request.audience,
    scope: request.scope,
    method: request.method,
    url: request.url,
    ...(request.headers === undefined ? {} : { headers: request.headers }),
    ...(request.body === undefined ? {} : { body: request.body }),
    await_approval: true,
  };
}

/**
 * The approval a sensitive request opened: the target route answered `approval-required`
 * with the approval's id, so nothing ran yet and the person decides on a card.
 */
function openedApproval(
  outcome: PersonActionOutcome,
): { approvalId: string; expiresAtMs: number | undefined } | undefined {
  if (!outcome.ok || outcome.status !== 403) return undefined;
  const approvalId = ownValue(outcome.body, "approval_id");
  if (
    ownValue(outcome.body, "slug") !== APPROVAL_REQUIRED_SLUG ||
    typeof approvalId !== "string" || !UUID_PATTERN.test(approvalId)
  ) return undefined;
  return { approvalId, expiresAtMs: parseInstantMs(ownValue(outcome.body, "expires_at")) };
}

const CHECK_FIRST = "Check whether it happened before trying again.";

/**
 * What the tool sees once the person's approval settled, timed out or could no longer be
 * read: the route's own status and body once the approved request ran, a refusal for a
 * denial or an expiry, and otherwise an outcome that is not known.
 */
function approvalToolOutcome(outcome: DelegatedApprovalOutcome): PersonActionOutcome {
  switch (outcome.status) {
    case "denied":
      return {
        ok: false,
        code: "refused",
        status: 403,
        reason: "The person denied this request. Nothing was changed. " +
          "Do not ask again or try to do it another way." + denialComment(outcome.result),
      };
    case "expired":
      return {
        ok: false,
        code: "refused",
        status: 403,
        reason: "The approval card expired before the person decided. Nothing was changed. " +
          "Ask again only if the person asks you to.",
      };
    case "executed":
    case "failed": {
      const httpStatus = ownValue(outcome.result, "http_status");
      if (
        typeof httpStatus === "number" && Number.isInteger(httpStatus) && httpStatus >= 100 &&
        httpStatus <= 599
      ) {
        // The approved request ran through its route: the tool reads the route's answer.
        const body = ownValue(outcome.result, "body");
        return { ok: true, status: httpStatus, body: (body ?? null) as PersonActionResultBody };
      }
      if (outcome.status === "failed") {
        // Never reached the route, for example because the agent's consent or allowance ended.
        return {
          ok: false,
          code: "refused",
          status: 403,
          reason: "The person approved this request, but Veryfront did not run it, " +
            "so nothing was changed.",
        };
      }
      return unavailable(
        `The person approved this request, but Veryfront did not record its result. ${CHECK_FIRST}`,
      );
    }
    case "unknown":
      return unavailable(
        `The person approved this request, but Veryfront does not know whether it ran. ${CHECK_FIRST}`,
      );
    case "lost":
      return unavailable(
        `Veryfront can no longer follow the approval of this request${
          outcome.approved ? " after the person approved it" : ""
        }. ${CHECK_FIRST}`,
      );
    case "timed_out":
      if (outcome.runEnding && !outcome.approved) {
        // The card may still be open: an approval given after the run stops still runs it.
        return unavailable(
          "This run reached its time limit before the person decided, so it stopped waiting. " +
            "The approval card may still be open, and if the person approves it, Veryfront " +
            "still runs the request. Tell the person, and check whether it happened before " +
            "trying again.",
        );
      }
      return unavailable(
        outcome.approved
          ? `The person approved this request, but it did not finish in time. ${CHECK_FIRST}`
          : `The approval of this request did not settle in time. ${CHECK_FIRST}`,
      );
  }
}

type PersonActionResultBody = Extract<PersonActionOutcome, { ok: true }>["body"];

const DEFAULT_APPROVAL_CLOCK: DelegatedApprovalClock = {
  now: Date.now,
  sleep: (ms, signal) => sleep(ms, signal),
};

/** What reading this run's approvals needs: the action's own endpoint and credentials. */
type ApprovalReadScope = {
  endpoint: string;
  writerToken: string;
  read: ReadBrokerCredential;
  transport: typeof globalThis.fetch;
  lifetime: AbortSignal;
  clock: DelegatedApprovalClock;
};

/**
 * Read an approval this run's customer agent opened, with the same credentials as the
 * action itself, on the broker's own status route.
 */
function approvalReader(
  scope: ApprovalReadScope,
  approvalId: string,
  waitSignal: AbortSignal,
): DelegatedApprovalStatusRead {
  const statusUrl = `${scope.endpoint}/approvals/${encode(approvalId)}`;
  return async (readSignal) => {
    // The wait's own signal ends a read too: the run's reporting deadline among others.
    const signal = AbortSignal.any([
      waitSignal,
      ...(readSignal ? [readSignal] : []),
      AbortSignal.timeout(APPROVAL_READ_TIMEOUT_MS),
    ]);
    const credential = await brokerCredential(scope.read, signal);
    const response = await scope.transport(statusUrl, {
      method: "GET",
      redirect: "error",
      signal,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${scope.writerToken}`,
        [MANAGED_EXECUTOR_BROKER_CREDENTIAL_HEADER]: credential,
      },
    });
    try {
      return await readApprovalStatus(response, signal);
    } finally {
      discardBody(response);
    }
  };
}

async function readApprovalStatus(
  response: Response,
  signal: AbortSignal,
): Promise<{ status: number; body: unknown } | undefined> {
  if (response.status < 200 || response.status > 299) {
    return { status: response.status, body: undefined };
  }
  const content = await readResponseBytesPrefix(response, PERSON_ACTION_MAX_RESULT_BYTES, signal);
  if (content.truncated) return undefined;
  return {
    status: response.status,
    body: privateJsonParse(new TextDecoder("utf-8", { fatal: true }).decode(content.bytes)),
  };
}

function discardBody(response: Response): void {
  if (!response.body || response.bodyUsed) return;
  void Promise.resolve().then(() => response.body?.cancel()).catch(() => undefined);
}

/**
 * Wait on an approval card with the session's run budget paused for the wait, if the session
 * lends a hold: the budget resumes once the wait settles or its window ends.
 */
async function holdingApprovalWait<T>(
  approval: OpenedApproval,
  options: HostedPersonActionOptions | undefined,
  scope: ApprovalWaitScope,
  now: () => number,
  wait: (endsByMs: number | undefined) => Promise<T>,
): Promise<T> {
  const at = now();
  const stopsBefore = options?.sessionStopsAt?.();
  const release = options?.holdApprovalWait?.(approval.expiresAtMs, scope);
  try {
    // Read again once the hold moved the session's stop: the wait never runs into it, and the
    // run keeps time to report once it settles.
    const stopsAfter = options?.sessionStopsAt?.(
      approvalWaitWindowEnd(at, approval.expiresAtMs, scope),
    );
    return await wait(
      stopsBefore === undefined || stopsAfter === undefined
        ? undefined
        : approvalWaitEndsBy(at, stopsBefore, stopsAfter),
    );
  } finally {
    release?.();
  }
}

/**
 * A sensitive request opens the person's approval card and runs nothing yet. Wait, as the
 * built-in agent does, until the person decides and the approved request ran, or the card
 * lapses; only then does the tool get its answer.
 */
async function settleApproval(
  scope: ApprovalReadScope,
  outcome: PersonActionOutcome,
  callSignal: AbortSignal,
  options?: HostedPersonActionOptions,
): Promise<PersonActionOutcome> {
  const approval = openedApproval(outcome);
  if (!approval) return outcome;
  const waitSignal = AbortSignal.any([scope.lifetime, callSignal]);
  try {
    return approvalToolOutcome(
      // The wait goes on while the API runs the approved action, so the hold covers that too.
      await holdingApprovalWait(
        approval,
        options,
        { includesExecution: true },
        scope.clock.now,
        (endsByMs) =>
          waitForDelegatedApproval(
            approvalReader(scope, approval.approvalId, waitSignal),
            approval.expiresAtMs,
            waitSignal,
            scope.clock,
            endsByMs === undefined ? undefined : { endsByMs },
          ),
      ),
    );
  } catch {
    callSignal.throwIfAborted();
    scope.lifetime.throwIfAborted();
    return unavailable(
      `Veryfront can no longer follow the approval of this request. ${CHECK_FIRST}`,
    );
  }
}

/**
 * A sensitive delegated request opened the person's approval card and sent nothing. Wait until the
 * person decides. Once they approve, `resend` sends the identical request once, and the API claims
 * the approval right before it sends it. A denial or an expiry is a refusal; an approval another
 * call already claimed was sent, so it is never sent again.
 */
async function settleDelegatedApproval(
  scope: ApprovalReadScope,
  approval: OpenedApproval,
  resend: () => Promise<PersonActionOutcome>,
  callSignal: AbortSignal,
  options?: HostedPersonActionOptions,
): Promise<PersonActionOutcome> {
  const waitSignal = AbortSignal.any([scope.lifetime, callSignal]);
  let outcome: DelegatedApprovalClaimOutcome;
  try {
    // Only the wait pauses the budget; the resend after an approval counts as usual.
    outcome = await holdingApprovalWait(
      approval,
      options,
      {},
      scope.clock.now,
      (endsByMs) =>
        waitForDelegatedApproval(
          approvalReader(scope, approval.approvalId, waitSignal),
          approval.expiresAtMs,
          waitSignal,
          scope.clock,
          { stopWhenApproved: true, ...(endsByMs === undefined ? {} : { endsByMs }) },
        ),
    );
  } catch {
    callSignal.throwIfAborted();
    scope.lifetime.throwIfAborted();
    return unavailable(
      `Veryfront can no longer follow the approval of this request. ${CHECK_FIRST}`,
    );
  }
  switch (outcome.status) {
    case "approved":
      return await resend();
    case "denied":
      return {
        ok: false,
        code: "refused",
        status: 403,
        reason: "The person denied this request. Nothing was sent. " +
          "Do not ask again or try to do it another way." + denialComment(outcome.result),
      };
    case "expired":
      return {
        ok: false,
        code: "refused",
        status: 403,
        reason: "The approval of this request lapsed before it was sent. Nothing was sent. " +
          "Ask again only if the person asks you to.",
      };
    case "executing":
    case "executed":
    case "failed":
    case "unknown":
      // Another call already claimed the approval and sent the request; its answer is not kept.
      return unavailable(
        `The person approved this request and Veryfront already sent it, but its answer is not known here. ${CHECK_FIRST}`,
      );
    case "timed_out":
      if (outcome.runEnding && !outcome.approved) {
        // Only this run sends the approved request, so an approval given after it stops lapses.
        return {
          ok: false,
          code: "refused",
          status: 403,
          reason: "This run reached its time limit before the person decided, so it stopped " +
            "waiting. Nothing was sent, and an approval given now will not send it. " +
            "Tell the person; ask again only if they ask you to.",
        };
      }
      return approvalToolOutcome(outcome);
    case "lost":
      return approvalToolOutcome(outcome);
  }
}

/**
 * Host only, after admission. Nothing is added to executor data: the writer token and the
 * credential reader stay in this closure, keyed by the admission writer's private identity.
 */
export function registerHostedPersonActionCapability(
  admitToolCall: AdmitExecutorToolCall,
  input: {
    apiUrl: string;
    /** The run's event writer token. */
    writerToken: string;
    readBrokerCredential: ReadBrokerCredential;
    signal: AbortSignal;
    fetch?: typeof globalThis.fetch;
    timeoutMs?: number;
    /** The wait for an approval card's decision; tests replace it. */
    clock?: DelegatedApprovalClock;
  },
): void {
  const owner = getToolCallAdmissionOwner(admitToolCall);
  if (!owner || !input.writerToken || typeof input.readBrokerCredential !== "function") {
    throw new TypeError("Person actions need a bound admission writer and broker credential");
  }
  if (hasHostedPersonActionCapability(admitToolCall)) {
    throw new TypeError("Person actions are already bound");
  }
  const apiUrl = requireHostPrivateApiHttps(input.apiUrl);
  let base = apiUrl;
  while (base.endsWith("/")) base = base.slice(0, -1);
  const url = new URL(`${base}/runs/${encode(owner.canonicalRunId)}/delegated-actions`);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new TypeError("Person actions require an HTTPS API endpoint");
  }
  const endpoint = url.href;
  const delegatedEndpoint = new URL(
    `${base}/runs/${encode(owner.canonicalRunId)}/delegated-requests`,
  ).href;
  const writerToken = input.writerToken;
  const read = input.readBrokerCredential;
  const lifetime = input.signal;
  const transport = input.fetch ?? createVeryfrontApiOriginBoundOutboundFetch(apiUrl);
  const timeoutMs = Math.min(input.timeoutMs ?? PERSON_ACTION_TIMEOUT_MS, PERSON_ACTION_TIMEOUT_MS);
  const clock: DelegatedApprovalClock = input.clock ?? DEFAULT_APPROVAL_CLOCK;
  const approvals: ApprovalReadScope = { endpoint, writerToken, read, transport, lifetime, clock };
  const brokerHeaders = (credential: string) => ({
    accept: "application/json",
    authorization: `Bearer ${writerToken}`,
    "content-type": "application/json",
    [MANAGED_EXECUTOR_BROKER_CREDENTIAL_HEADER]: credential,
  });

  /**
   * Send an approved delegated request again, once: the same body, so the same tool call and
   * admission receipt, audience, scope, method, URL, headers and body, within its own deadline.
   */
  const resendDelegated = async (
    body: string,
    callSignal: AbortSignal,
  ): Promise<PersonActionOutcome> => {
    const signal = AbortSignal.any([lifetime, callSignal, AbortSignal.timeout(timeoutMs)]);
    let response: Response | undefined;
    try {
      const credential = await brokerCredential(read, signal);
      response = await transport(delegatedEndpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: brokerHeaders(credential),
        body,
      });
      const answer = await readDelegatedAnswer(response, signal);
      if (answer.kind === "approval") {
        // Never a second wait: the approval is still open, so nothing was sent.
        return {
          ok: false,
          code: "refused",
          status: response.status,
          reason: "Veryfront still holds this request for the person's approval. Nothing was sent.",
        };
      }
      const outcome = answer.outcome;
      if (!outcome.ok && outcome.code === "unavailable") {
        return { ...outcome, reason: boundedReason(`${outcome.reason} ${CHECK_FIRST}`) };
      }
      return outcome;
    } catch {
      callSignal.throwIfAborted();
      lifetime.throwIfAborted();
      return unavailable(
        `The person approved this request, but Veryfront could not be reached to send it. ${CHECK_FIRST}`,
      );
    } finally {
      if (response) discardBody(response);
    }
  };

  const act: HostedPersonAction = async (input, callSignal, options) => {
    const { toolCallId } = input;
    const delegated = "delegatedRequest" in input ? input.delegatedRequest : undefined;
    // The receipt of the tool call asking, as this run's own admission writer recorded it.
    const receipt = getCurrentToolCallAdmissionReceipt();
    if (
      !receipt || getCurrentToolCallAdmissionSource() !== admitToolCall ||
      receipt.toolCallId !== toolCallId ||
      receipt.runId.toLowerCase() !== owner.canonicalRunId.toLowerCase() ||
      receipt.projectId.toLowerCase() !== owner.projectId.toLowerCase()
    ) {
      return unavailable("This tool call was not admitted to act for the person.");
    }
    const deadline = new AbortController();
    const signal = AbortSignal.any([lifetime, callSignal, deadline.signal]);
    const timer = setTimeout(
      () => deadline.abort(new DOMException("Person action timed out", "TimeoutError")),
      timeoutMs,
    );
    let response: Response | undefined;
    try {
      signal.throwIfAborted();
      let credential: string;
      try {
        credential = await brokerCredential(read, signal);
      } catch {
        signal.throwIfAborted();
        return unavailable("The managed executor broker has no workload credential.");
      }
      const tool_call_admission = {
        occurrence_id: receipt.occurrenceId,
        admission_event_id: receipt.admissionEventId,
        start_event_id: receipt.startEventId,
        tool_call_id: receipt.toolCallId,
        public_tool_call_id: receipt.publicToolCallId,
        run_id: receipt.runId,
        project_id: receipt.projectId,
      };
      const headers = brokerHeaders(credential);
      if (delegated) {
        // The API derives the idempotency key from the admitted tool call and the request; none
        // is sent. It attaches the audience's token itself: none passes through here.
        const body = privateJsonStringify({
          ...delegatedRequestBody(delegated),
          tool_call_admission,
        });
        response = await transport(delegatedEndpoint, {
          method: "POST",
          redirect: "error",
          signal,
          headers,
          body,
        });
        const answer = await readDelegatedAnswer(response, signal);
        clearTimeout(timer);
        if (answer.kind === "outcome") return answer.outcome;
        return await settleDelegatedApproval(
          approvals,
          answer.approval,
          () => resendDelegated(body, callSignal),
          callSignal,
          options,
        );
      }
      const action = (input as Extract<typeof input, { action: unknown }>).action;
      // The API derives the idempotency key from the admitted tool call; none is sent.
      response = await transport(endpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers,
        body: privateJsonStringify({
          capability: action.capability,
          method: action.method,
          path: action.path,
          ...(action.query === undefined ? {} : { query: action.query }),
          ...(action.body === undefined ? {} : { body: action.body }),
          tool_call_admission,
        }),
      });
      const outcome = await readOutcome(response, signal);
      clearTimeout(timer);
      return await settleApproval(approvals, outcome, callSignal, options);
    } catch {
      // A transport error can quote the request; only a fixed reason reaches the tool.
      callSignal.throwIfAborted();
      lifetime.throwIfAborted();
      return unavailable("The Veryfront API could not be reached.");
    } finally {
      clearTimeout(timer);
      if (response?.body && !response.bodyUsed) {
        void Promise.resolve().then(() => response!.body?.cancel()).catch(() => {});
      }
    }
  };
  bindHostedPersonActionCapability(admitToolCall, act);
}
