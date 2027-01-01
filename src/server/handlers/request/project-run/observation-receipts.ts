import { DurableRunEventPersistenceError } from "#veryfront/agent/hosted/durable-run-event-sink.ts";
import { primordialArrayValues } from "#veryfront/platform/compat/primordials/array.ts";
import { readEmbeddingCallDescriptor } from "#veryfront/runtime/embedding-model-call-context.ts";
import {
  type AgentRunModelCallCaptureReceipt,
  readModelCallCaptureWireReceipt,
} from "#veryfront/runtime/model-call-capture-receipt.ts";
import type { createPrivateMap } from "#veryfront/security/private-map.ts";

const ArrayIsArray = Array.isArray;
const ObjectFreeze = Object.freeze;
const IntrinsicReflectApply = Reflect.apply;
const StringToLowerCase = String.prototype.toLowerCase;

function freezeProjectModelCallCaptureReceipt(
  receipt: AgentRunModelCallCaptureReceipt,
): AgentRunModelCallCaptureReceipt {
  return IntrinsicReflectApply(ObjectFreeze, Object, [{
    eventId: receipt.eventId,
    projectId: receipt.projectId,
    runId: receipt.runId,
    modelCallId: receipt.modelCallId,
    ...("kind" in receipt ? { kind: receipt.kind, requestSha256: receipt.requestSha256 } : {}),
  }]) as AgentRunModelCallCaptureReceipt;
}

function storeProjectRunModelCaptureReceipts(
  owner: { projectId: string; canonicalRunId: string },
  endpoint: "events" | "embedding-contexts",
  captures: unknown,
  receipts: ReturnType<
    typeof createPrivateMap<string, ReturnType<typeof freezeProjectModelCallCaptureReceipt>>
  >,
): void {
  if (captures !== undefined) {
    if (!ArrayIsArray(captures)) {
      throw new DurableRunEventPersistenceError(
        "Project run observation model-call receipt is invalid",
      );
    }
    for (const capture of primordialArrayValues(captures)) {
      const receipt = readModelCallCaptureWireReceipt(capture);
      if (
        receipt === undefined || (endpoint === "embedding-contexts") !== ("kind" in receipt) ||
        (IntrinsicReflectApply(StringToLowerCase, receipt.runId, []) as string) !==
          (IntrinsicReflectApply(StringToLowerCase, owner.canonicalRunId, []) as string) ||
        (IntrinsicReflectApply(StringToLowerCase, receipt.projectId, []) as string) !==
          (IntrinsicReflectApply(StringToLowerCase, owner.projectId, []) as string)
      ) {
        throw new DurableRunEventPersistenceError(
          "Project run observation model-call receipt is invalid",
        );
      }
      receipts.set(
        IntrinsicReflectApply(StringToLowerCase, receipt.modelCallId, []) as string,
        freezeProjectModelCallCaptureReceipt(receipt),
      );
    }
  }
}

export function validateProjectRunObservationReceipt(
  input: { projectId: string; canonicalRunId: string },
  endpoint: "events" | "embedding-contexts",
  events: readonly Record<string, unknown>[],
  body: unknown,
  modelCallCaptureReceipts: ReturnType<
    typeof createPrivateMap<string, AgentRunModelCallCaptureReceipt>
  >,
): Record<string, unknown> {
  if (!body || typeof body !== "object" || ArrayIsArray(body)) {
    throw new DurableRunEventPersistenceError(
      "Project run observation append receipt is invalid",
    );
  }
  const receipt = body as Record<string, unknown>;
  if (receipt.run_id !== input.canonicalRunId) {
    throw new DurableRunEventPersistenceError(
      "Project run observation append identified a different run",
    );
  }
  storeProjectRunModelCaptureReceipts(
    input,
    endpoint,
    receipt.model_call_captures,
    modelCallCaptureReceipts,
  );
  if (endpoint === "embedding-contexts") {
    for (const event of primordialArrayValues(events)) {
      const descriptor = readEmbeddingCallDescriptor(event.embedding);
      const key = typeof event.modelCallId === "string"
        ? IntrinsicReflectApply(StringToLowerCase, event.modelCallId, []) as string
        : undefined;
      const capture = key === undefined ? undefined : modelCallCaptureReceipts.get(key);
      if (
        !descriptor || !capture || !("kind" in capture) || capture.kind !== "embedding" ||
        !("requestSha256" in capture) ||
        capture.requestSha256 !== descriptor.requestSha256
      ) {
        throw new DurableRunEventPersistenceError(
          "Durable model capture receipt is missing or invalid",
        );
      }
    }
  }
  return receipt;
}
