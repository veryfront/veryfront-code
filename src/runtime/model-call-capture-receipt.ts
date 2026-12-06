import { defineSchema } from "#veryfront/schemas/index.ts";

/** Receipt shape only; authenticated append and owner checks establish its provenance. */
export const getModelCallCaptureReceiptSchema = defineSchema((v) => {
  const identity = {
    eventId: v.string().min(1),
    projectId: v.string().uuid(),
    runId: v.string().uuid(),
    modelCallId: v.string().uuid(),
  };
  return v.union([
    v.object(identity).strict(),
    v.object({
      ...identity,
      kind: v.literal("embedding"),
      requestSha256: v.string().regex(/^[a-f0-9]{64}$/),
    }).strict(),
  ]);
});

/** Strict wire shape, retained for acknowledgement contracts that expose wire names. */
export const getModelCallCaptureRawWireReceiptSchema = defineSchema((v) => {
  const identity = {
    event_id: v.string().min(1),
    project_id: v.string().uuid(),
    run_id: v.string().uuid(),
    model_call_id: v.string().uuid(),
  };
  return v.union([
    v.object(identity).strict(),
    v.object({
      ...identity,
      kind: v.literal("embedding"),
      request_sha256: v.string().regex(/^[a-f0-9]{64}$/),
    }).strict(),
  ]);
});

/** Closed wire parser retains the capture kind and exact request binding. */
export const getModelCallCaptureWireReceiptSchema = defineSchema(() =>
  getModelCallCaptureRawWireReceiptSchema().transform((receipt) =>
    getModelCallCaptureReceiptSchema().parse({
      eventId: receipt.event_id,
      projectId: receipt.project_id,
      runId: receipt.run_id,
      modelCallId: receipt.model_call_id,
      ...("kind" in receipt ? { kind: receipt.kind, requestSha256: receipt.request_sha256 } : {}),
    })
  )
);

export type AgentRunModelCallCaptureReceipt = ReturnType<
  ReturnType<typeof getModelCallCaptureReceiptSchema>["parse"]
>;

const receiptOwnKeys = Reflect.ownKeys;
const receiptGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const receiptHasOwn = Object.hasOwn;
const receiptReflectApply = Reflect.apply;
const receiptRegExpTest = RegExp.prototype.test;
const receiptArrayIsArray = Array.isArray;
const receiptUuid =
  /^(?:[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
const receiptHash = /^[a-f0-9]{64}$/;

/** Host parser does not invoke project-replaceable array hooks or accessors. */
function readCaptureReceipt(
  value: unknown,
  wire: boolean,
): AgentRunModelCallCaptureReceipt | undefined {
  if (value === null || typeof value !== "object" || receiptArrayIsArray(value)) return undefined;
  const keys = receiptReflectApply(receiptOwnKeys, undefined, [value]) as PropertyKey[];
  const read = (key: string): unknown => {
    const descriptor = receiptReflectApply(receiptGetOwnPropertyDescriptor, undefined, [
      value,
      key,
    ]) as PropertyDescriptor | undefined;
    return descriptor?.enumerable === true && receiptHasOwn(descriptor, "value")
      ? descriptor.value
      : undefined;
  };
  const eventId = read(wire ? "event_id" : "eventId"),
    projectId = read(wire ? "project_id" : "projectId"),
    runId = read(wire ? "run_id" : "runId"),
    modelCallId = read(wire ? "model_call_id" : "modelCallId");
  if (
    typeof eventId !== "string" || eventId.length === 0 || typeof projectId !== "string" ||
    typeof runId !== "string" || typeof modelCallId !== "string"
  ) return undefined;
  if (
    !receiptReflectApply(receiptRegExpTest, receiptUuid, [projectId]) ||
    !receiptReflectApply(receiptRegExpTest, receiptUuid, [runId]) ||
    !receiptReflectApply(receiptRegExpTest, receiptUuid, [modelCallId])
  ) return undefined;
  const kind = read("kind"), requestSha256 = read(wire ? "request_sha256" : "requestSha256");
  if (keys.length === 4 && kind === undefined && requestSha256 === undefined) {
    return { eventId, projectId, runId, modelCallId };
  }
  if (
    keys.length !== 6 || kind !== "embedding" || typeof requestSha256 !== "string" ||
    !receiptReflectApply(receiptRegExpTest, receiptHash, [requestSha256])
  ) return undefined;
  return { eventId, projectId, runId, modelCallId, kind, requestSha256 };
}

/** Read a strict internal receipt without invoking project-controlled hooks. */
export function readModelCallCaptureReceipt(
  value: unknown,
): AgentRunModelCallCaptureReceipt | undefined {
  return readCaptureReceipt(value, false);
}

/** Read a strict wire receipt without invoking project-controlled hooks. */
export function readModelCallCaptureWireReceipt(
  value: unknown,
): AgentRunModelCallCaptureReceipt | undefined {
  return readCaptureReceipt(value, true);
}
