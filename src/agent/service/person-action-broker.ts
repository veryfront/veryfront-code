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
import { brokerCredential, type ReadBrokerCredential } from "./runtime-admission-transport.ts";

/** The API's broker endpoint authenticates the broker by this header, beside the writer token. */
export const MANAGED_EXECUTOR_BROKER_CREDENTIAL_HEADER =
  "X-Veryfront-Managed-Executor-Broker-Credential";
/** Synchronous target routes answer within this; the API enforces its own limits as well. */
const PERSON_ACTION_TIMEOUT_MS = 60_000;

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
      return await readOutcome(response, signal);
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
