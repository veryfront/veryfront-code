/**
 * The managed executor broker's half of `context.asPerson`: it asks the Veryfront API to act for
 * the person, with credentials only the broker holds.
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
  type HostedPersonAction,
  PERSON_ACTION_MAX_REASON_LENGTH,
  PERSON_ACTION_MAX_RESULT_BYTES,
  type PersonActionOutcome,
} from "../hosted/project-person-action.ts";
import {
  APPROVAL_REQUIRED_SLUG,
  type DelegatedApprovalClock,
  type DelegatedApprovalOutcome,
  type DelegatedApprovalStatusRead,
  parseInstantMs,
  UUID_PATTERN,
  waitForDelegatedApproval,
} from "../hosted/delegated-user-approval.ts";
import { ownValue } from "../hosted/delegated-user-http.ts";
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

function unavailable(reason: string): PersonActionOutcome {
  return { ok: false, code: "unavailable", reason };
}

function refusalReason(status: number, value: unknown): string {
  const problem = getProblemSchema().safeParse(value);
  const detail = problem.success ? problem.data.detail : undefined;
  const reason = detail
    ? `Veryfront refused to act for the person (${status}): ${detail}`
    : `Veryfront refused to act for the person (${status}).`;
  return reason.length > PERSON_ACTION_MAX_REASON_LENGTH
    ? reason.slice(0, PERSON_ACTION_MAX_REASON_LENGTH)
    : reason;
}

/** The endpoint's answer as the tool may see it: the route's status and body, or why not. */
async function readOutcome(response: Response, signal: AbortSignal): Promise<PersonActionOutcome> {
  const content = await readResponseBytesPrefix(response, PERSON_ACTION_MAX_RESULT_BYTES, signal);
  if (content.truncated) return unavailable("The Veryfront API answer is too large for the tool.");
  let value: unknown = null;
  try {
    if (content.bytes.length > 0) {
      value = privateJsonParse(new TextDecoder("utf-8", { fatal: true }).decode(content.bytes));
    }
  } catch {
    value = null;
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
          "Do not ask again or try to do it another way.",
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
  return async () => {
    const signal = AbortSignal.any([waitSignal, AbortSignal.timeout(APPROVAL_READ_TIMEOUT_MS)]);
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
 * A sensitive request opens the person's approval card and runs nothing yet. Wait, as the
 * built-in agent does, until the person decides and the approved request ran, or the card
 * lapses; only then does the tool get its answer.
 */
async function settleApproval(
  scope: ApprovalReadScope,
  outcome: PersonActionOutcome,
  callSignal: AbortSignal,
): Promise<PersonActionOutcome> {
  const approval = openedApproval(outcome);
  if (!approval) return outcome;
  const waitSignal = AbortSignal.any([scope.lifetime, callSignal]);
  try {
    return approvalToolOutcome(
      await waitForDelegatedApproval(
        approvalReader(scope, approval.approvalId, waitSignal),
        approval.expiresAtMs,
        waitSignal,
        scope.clock,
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
  const writerToken = input.writerToken;
  const read = input.readBrokerCredential;
  const lifetime = input.signal;
  const transport = input.fetch ?? createVeryfrontApiOriginBoundOutboundFetch(apiUrl);
  const timeoutMs = Math.min(input.timeoutMs ?? PERSON_ACTION_TIMEOUT_MS, PERSON_ACTION_TIMEOUT_MS);
  const clock: DelegatedApprovalClock = input.clock ?? DEFAULT_APPROVAL_CLOCK;
  const approvals: ApprovalReadScope = { endpoint, writerToken, read, transport, lifetime, clock };

  const act: HostedPersonAction = async ({ toolCallId, action }, callSignal) => {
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
      // The API derives the idempotency key from the admitted tool call; none is sent.
      response = await transport(endpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${writerToken}`,
          "content-type": "application/json",
          [MANAGED_EXECUTOR_BROKER_CREDENTIAL_HEADER]: credential,
        },
        body: privateJsonStringify({
          capability: action.capability,
          method: action.method,
          path: action.path,
          ...(action.query === undefined ? {} : { query: action.query }),
          ...(action.body === undefined ? {} : { body: action.body }),
          tool_call_admission: {
            occurrence_id: receipt.occurrenceId,
            admission_event_id: receipt.admissionEventId,
            start_event_id: receipt.startEventId,
            tool_call_id: receipt.toolCallId,
            public_tool_call_id: receipt.publicToolCallId,
            run_id: receipt.runId,
            project_id: receipt.projectId,
          },
        }),
      });
      const outcome = await readOutcome(response, signal);
      clearTimeout(timer);
      return await settleApproval(approvals, outcome, callSignal);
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
