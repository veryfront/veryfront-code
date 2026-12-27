import type {
  RunEventAppend,
  RunStepKind,
} from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { cancelPrivateStream } from "#veryfront/security/private-stream.ts";
import { UUID_PATTERN } from "#veryfront/chat/conversation.ts";
import { ORCHESTRATION_ERROR } from "#veryfront/errors";
import { MAX_ROOT_RUN_EVENT_WRITER_TOKEN_BYTES } from "#veryfront/agent/conversation/run-event-limits.ts";
const parse = JSON.parse;
const decode = atob;
const indexOf = String.prototype.indexOf;
const slice = String.prototype.slice;
const apply = Reflect.apply;
const regexpExec = RegExp.prototype.exec;
const uuid = new RegExp(`^(?:${UUID_PATTERN.source})$`, UUID_PATTERN.flags);

/** Routing hints only: the API validates the unchanged issuer token and its current execution lease. */
export function readProjectExecutionParent(
  token: string,
  runId: string,
  projectId: string,
): { canonicalRunId: string; attemptId: string } {
  try {
    if (!token || token.length > MAX_ROOT_RUN_EVENT_WRITER_TOKEN_BYTES) throw new Error();
    const first = apply(indexOf, token, ["."]);
    const second = apply(indexOf, token, [".", first + 1]);
    if (first < 0 || second <= first + 1) throw new Error();
    const encoded: string = apply(slice, token, [first + 1, second]);
    let base64 = "";
    for (let offset = 0; offset < encoded.length; offset++) {
      const character = apply(slice, encoded, [offset, offset + 1]);
      base64 += character === "-" ? "+" : character === "_" ? "/" : character;
    }
    const value = parse(decode(base64));
    if (
      value.tokenUse !== "run_event_writer" || value.runId !== runId ||
      value.projectId !== projectId ||
      typeof value.projectExecutionAttempt?.canonicalRunId !== "string" ||
      !apply(regexpExec, uuid, [value.projectExecutionAttempt.canonicalRunId]) ||
      typeof value.projectExecutionAttempt?.attemptId !== "string" ||
      !value.projectExecutionAttempt.attemptId ||
      typeof value.projectExecutionAttempt?.workerId !== "string" ||
      !value.projectExecutionAttempt.workerId
    ) throw new Error();
    return {
      canonicalRunId: value.projectExecutionAttempt.canonicalRunId,
      attemptId: value.projectExecutionAttempt.attemptId,
    };
  } catch {
    throw ORCHESTRATION_ERROR.create({
      detail: "Project child execution requires current run authority",
    });
  }
}

/** Child starts and finishes belong to the parent attempt, including on replay. */
export async function appendParentStep(
  binding: { hostAppend?: RunEventAppend; apiUrl: string; eventToken?: string },
  send: typeof fetch,
  parentId: string,
  kind: RunStepKind,
  digest: string,
  body: string,
  signal: AbortSignal,
) {
  if (binding.hostAppend) {
    const reply = await binding.hostAppend("events", body, signal, digest, kind);
    if (reply.body) await cancelPrivateStream(reply.body);
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status };
  }
  const response = await send(`${binding.apiUrl}/runs/${parentId}/events`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${binding.eventToken}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `${kind}:${digest}`,
    },
    body,
    signal,
  });
  await response.body?.cancel();
  return { ok: response.ok, status: response.status };
}
