import { MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES } from "#veryfront/agent/conversation/run-event-limits.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import { cancelPrivateStream } from "#veryfront/security/private-stream.ts";
import {
  readRunReply,
  type RunHostWrite,
} from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import type { TaskContext } from "#veryfront/task/types.ts";
import { ORCHESTRATION_ERROR } from "#veryfront/errors";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { appendParentStep, readProjectExecutionParent } from "./project-run-parent.ts";

const encodeComponent = encodeURIComponent;
const readJson = Response.prototype.json;
const stringify = JSON.stringify;
const hasOwn = Object.hasOwn;
const apply = Reflect.apply;

function serializeHostAdmission(payload: unknown): string {
  const body = stringify(payload);
  const limit = MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES;
  if (utf8ByteLength(body, limit) > limit) {
    throw ORCHESTRATION_ERROR.create({ detail: "Task child admission exceeds the 10 MiB limit" });
  }
  return body;
}

/** Ingress owns credentials; task code gets only a parent-bound child capability. */
export function createTaskChildRunner(binding: {
  runId: string;
  projectId: string;
  apiUrl: string;
  eventToken?: string;
  hostAppend?: RunHostWrite;
  authToken: string;
  signal: AbortSignal;
  fetch: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
}): NonNullable<TaskContext["runChild"]> {
  return async (request) => {
    binding.signal.throwIfAborted();
    if (
      !request.idempotencyKey || request.idempotencyKey.length > 255 ||
      /\s/.test(request.idempotencyKey)
    ) {
      throw ORCHESTRATION_ERROR.create({ detail: "Task child requires a stable Idempotency-Key" });
    }
    const { canonicalRunId: parentId, attemptId } = readProjectExecutionParent(
      binding.eventToken ?? "",
      binding.runId,
      binding.projectId,
    );
    const key = await computeHash(`${parentId}:${request.idempotencyKey}`);
    const invocationKey = `task-child:${key}`;
    const startKey = await computeHash(`${parentId}:${attemptId}:${request.idempotencyKey}`);
    const headers = () => ({
      Authorization: `Bearer ${binding.authToken}`,
      "Content-Type": "application/json",
    });
    const payload = { target: request.target, input: request.input ?? null };
    const admission = binding.hostAppend
      ? { send: binding.hostAppend, body: serializeHostAdmission(payload) }
      : undefined;
    const start = await appendParentStep(
      binding,
      binding.fetch,
      parentId,
      "task-child-start",
      startKey,
      stringify({ events: [{ type: "STEP_STARTED", stepId: invocationKey }] }),
      binding.signal,
    );
    if (!start.ok) {
      throw ORCHESTRATION_ERROR.create({ detail: `Task child start failed (${start.status})` });
    }
    let receipt: unknown;
    if (admission) {
      const admitted = await admission.send(
        "task-child",
        admission.body,
        binding.signal,
        key,
      );
      if (admitted.status < 200 || admitted.status >= 300) {
        if (admitted.body) await cancelPrivateStream(admitted.body);
        throw ORCHESTRATION_ERROR.create({
          detail: `Task child admission failed (${admitted.status})`,
        });
      }
      receipt = await readRunReply(admitted);
    } else {
      const admitted = await binding.fetch(`${binding.apiUrl}/runs`, {
        method: "POST",
        signal: binding.signal,
        headers: {
          ...headers(),
          "Idempotency-Key": invocationKey,
          "X-Veryfront-Run-Event-Token": binding.eventToken!,
        },
        body: stringify({
          project_id: binding.projectId,
          parent_run_id: parentId,
          ...payload,
        }),
      });
      if (!admitted.ok) {
        throw ORCHESTRATION_ERROR.create({
          detail: `Task child admission failed (${admitted.status})`,
        });
      }
      receipt = await apply(readJson, admitted, []);
    }
    const record = receipt && typeof receipt === "object" ? receipt as Record<string, unknown> : {};
    const childId = (hasOwn(record, "run_id") ? record.run_id : undefined) ??
      (hasOwn(record, "id") ? record.id : undefined);
    if (typeof childId !== "string" || !childId || childId === "." || childId === "..") {
      throw ORCHESTRATION_ERROR.create({ detail: "Task child admission omitted its identity" });
    }
    while (true) {
      binding.signal.throwIfAborted();
      const response = await binding.fetch(
        `${binding.apiUrl}/runs/${encodeComponent(childId)}`,
        { headers: headers(), signal: binding.signal },
      );
      if (!response.ok) {
        throw ORCHESTRATION_ERROR.create({
          detail: `Task child read failed (${response.status})`,
        });
      }
      const child = await apply(readJson, response, []);
      if (child.parent_run_id !== parentId || child.project_id !== binding.projectId) {
        throw ORCHESTRATION_ERROR.create({
          detail: "Task child result does not match its parent and project",
        });
      }
      if (child.status === "completed") return child.output;
      if (child.status === "failed" || child.status === "cancelled") {
        throw ORCHESTRATION_ERROR.create({
          detail: `Task child ${child.status}`,
        });
      }
      await (binding.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(
        250,
      );
    }
  };
}
