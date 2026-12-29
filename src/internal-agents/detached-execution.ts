import { captureRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { chainPrivatePromise, createPrivateDeferred } from "#veryfront/security/private-promise.ts";
import {
  getVerifiedNativeRecoveryExecutionView,
  type NativeRecoveryExecutionView,
} from "./native-recovery-execution-view.ts";
import type { VerifiedControlPlaneRequestClaims } from "./control-plane-auth.ts";
import { Buffer as NativeBuffer } from "node:buffer";
import { getPrivateStreamReader } from "#veryfront/security/private-stream.ts";
import { privateSha256Hex } from "#veryfront/security/private-sha256.ts";
import { ControlPlaneRequestError } from "./control-plane-auth.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { RuntimeRunAgentInput } from "./schema.ts";
import { getDetachedExecutionSchema } from "./detached-execution-contract.ts";

const NativeResponse = Response;
const responseBody = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "body")!.get!;
const responseStatus = Object.getOwnPropertyDescriptor(NativeResponse.prototype, "status")!.get!;
const now = Date.now;
const parseDate = Date.parse;
const min = Math.min;
const max = Math.max;
const timeout = AbortSignal.timeout;
const encodePath = encodeURIComponent;
const monotonicNow = performance.now.bind(performance);
const schedule = setTimeout;
const unschedule = clearTimeout;
const parse = JSON.parse;
const bufferFrom = NativeBuffer.from;
const bufferToString = NativeBuffer.prototype.toString;
const apply = Reflect.apply;
const envelopeSchema = defineSchema((v) =>
  v.object({
    run: v.object({
      runId: v.string().min(1),
      project: v.object({ projectId: v.string().uuid() }),
    }),
    detachedExecution: getDetachedExecutionSchema(),
  })
);
const readEnvelope = (value: unknown) => envelopeSchema().parse(value);
const heartbeatSchema = defineSchema((v) =>
  v.object({
    run_id: v.string().uuid(),
    expires_at: v.string().datetime(),
  }).strict()
);
const readHeartbeat = (value: unknown) => heartbeatSchema().parse(value);
const snapshotSchema = defineSchema((v) =>
  v.object({
    after_event_id: v.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
);
const readSnapshot = (value: unknown) => snapshotSchema().parse(value);

interface Outcome {
  finished: boolean;
  failed: boolean;
  finalText: string;
  restoredTextComplete: boolean;
  textBlock: { messageId: unknown; contentId: unknown } | undefined;
  output: { present: false } | { present: true; value: unknown };
  assertCurrent: () => void;
  cancel: (() => void) | undefined;
  paused: () => boolean;
}
const outcomes = createPrivateWeakStore<RuntimeRunAgentInput, Outcome>();

/** Keep lease loss bound to the original session signal, never a run-name lookup. */
export function bindDetachedExecutionCancellation(
  input: RuntimeRunAgentInput,
  cancel: () => void,
): void {
  const outcome = outcomes.get(input);
  if (!outcome) return;
  outcome.assertCurrent();
  if (outcome.cancel) throw new Error("Detached cancellation is already bound");
  outcome.cancel = cancel;
}

/** Bind the original private pause capability before execution starts. */
export function bindDetachedExecutionPause(
  input: RuntimeRunAgentInput,
  paused: () => boolean,
): void {
  const outcome = outcomes.get(input);
  if (!outcome) return;
  outcome.assertCurrent();
  outcome.paused = paused;
}

export function assertDetachedExecutionCurrent(input: RuntimeRunAgentInput): void {
  outcomes.get(input)?.assertCurrent();
}

/** Seed the finalizer before the resumed producer can emit any new deltas. */
export function restoreDetachedExecutionText(
  input: RuntimeRunAgentInput,
  text: string | undefined,
  completed = false,
) {
  const outcome = outcomes.get(input);
  if (!outcome) return;
  outcome.assertCurrent();
  if (text === undefined || outcome.finalText.length) {
    throw new Error("Missing or repeated native text restore");
  }
  appendDetachedText(outcome, text, false);
  outcome.restoredTextComplete = completed;
}

/** Observe only events emitted by the actual normal runtime, before presentation detaches. */
export function observeDetachedExecutionEvent(
  input: RuntimeRunAgentInput,
  event: string,
  payload: Record<string, unknown>,
): void {
  const outcome = outcomes.get(input);
  if (!outcome) return;
  if (event === "RunError") outcome.failed = true;
  if (event === "RunFinished") {
    outcome.finished = true;
    if (Object.hasOwn(payload, "result") && payload.result !== undefined) {
      const serialized = privateJsonStringify(payload.result);
      if (serialized.length > 8 * 1024 * 1024) {
        throw new Error("Detached output exceeds the runtime limit");
      }
      outcome.output = { present: true, value: parse(serialized) };
    }
  }
  if (event === "TextMessageStart" || event === "TextMessageEnd") {
    outcome.textBlock = undefined;
  }
  if (event !== "TextMessageContent" || typeof payload.delta !== "string" || !payload.delta) return;
  if (outcome.restoredTextComplete) return;
  const { messageId, contentId, delta } = payload;
  const previous = outcome.textBlock;
  const newBlock = !previous || previous.messageId !== messageId ||
    previous.contentId !== contentId;
  if (newBlock) outcome.textBlock = { messageId, contentId };
  appendDetachedText(outcome, delta, newBlock);
}

function appendDetachedText(outcome: Outcome, delta: string, newBlock: boolean) {
  const separator = newBlock && outcome.finalText.length ? "\n\n" : "";
  if (outcome.finalText.length + separator.length + delta.length > 8 * 1024 * 1024) {
    throw new Error("Detached final text exceeds the runtime limit");
  }
  outcome.finalText += separator + delta;
}

/** Validate signed native metadata without adding credentials to authored runtime input. */
export async function parseDetachedExecution(input: {
  rawBody: string;
  runId: string;
  projectId: string;
  claims?: VerifiedControlPlaneRequestClaims;
}) {
  const body: unknown = parse(input.rawBody);
  const envelope = readEnvelope(body);
  const execution = envelope.detachedExecution;
  const receipt = execution.receipt;
  if (
    receipt.runId !== input.runId || receipt.projectId !== input.projectId ||
    envelope.run.runId !== input.runId || envelope.run.project.projectId !== input.projectId
  ) {
    throw new ControlPlaneRequestError(401, "Detached execution identity mismatch");
  }
  if (typeof body !== "object" || body === null || !("detachedExecution" in body)) {
    throw new ControlPlaneRequestError(400, "Detached execution metadata is unavailable");
  }
  const { detachedExecution: _privateExecution, ...invocation } = body;
  const requestHash: string = apply(
    bufferToString,
    bufferFrom(privateSha256Hex(privateJsonStringify(invocation)), "hex"),
    ["base64url"],
  );
  if (requestHash !== receipt.requestHash || execution.expiresAtSeconds * 1000 <= now()) {
    throw new ControlPlaneRequestError(401, "Detached execution binding is invalid");
  }
  const nativeRecovery = input.claims && getVerifiedNativeRecoveryExecutionView(input.claims);
  if (
    nativeRecovery && (
      nativeRecovery.identity.projectId !== input.projectId ||
      nativeRecovery.identity.publicRunId !== input.runId ||
      nativeRecovery.generation.workerId !== receipt.leaseOwner ||
      nativeRecovery.generation.transportRecoveryAttempt !== receipt.transportRecoveryAttempt
    )
  ) throw new ControlPlaneRequestError(401, "Detached recovery generation mismatch");
  // Replacement requires actual protected boot and live ownership, never signed data alone.
  if (
    !nativeRecovery && (
      execution.hasPriorAcceptedExecution || execution.latestExternalEventSequence !== 0 ||
      receipt.transportRecoveryAttempt !== 0 || receipt.resumesDispatchAttemptId !== undefined
    )
  ) {
    throw new ControlPlaneRequestError(409, "Detached execution recovery is unavailable");
  }
  if (nativeRecovery) nativeRecoveryExecutions.set(execution, nativeRecovery);
  return execution;
}

const nativeRecoveryExecutions = createPrivateWeakStore<object, NativeRecoveryExecutionView>();
type NativeExecution = Awaited<ReturnType<typeof parseDetachedExecution>>;
interface OwnedExecution {
  attempt: string;
  runtimeInput: RuntimeRunAgentInput;
  requestHash: string;
  active: boolean;
  expiresAt: number;
  acceptance: Promise<string>;
  retired: Promise<void>;
}
const executions = createPrivateMap<string, OwnedExecution>();

function acceptedResponse(body: string): Response {
  return new NativeResponse(body, {
    status: 202,
    headers: { "content-type": "application/json" },
  });
}

/** Return only the exact accepted dispatch, before another recovery owner is acquired. */
export async function readAcceptedDetachedExecution(
  execution: NativeExecution,
): Promise<Response | undefined> {
  const prior = executions.get(`${execution.receipt.projectId}:${execution.receipt.runId}`);
  if (
    !prior || prior.attempt !== execution.receipt.dispatchAttemptId ||
    prior.requestHash !== execution.receipt.requestHash
  ) return undefined;
  const nativeRecovery = nativeRecoveryExecutions.get(execution);
  if (nativeRecovery) await nativeRecovery.assertCurrentOwnership();
  return acceptedResponse(await prior.acceptance);
}

/** The fixed native callback lifecycle owns execution independently of HTTP response lifetime. */
export async function startDetachedProjectAgent(input: {
  execution: NativeExecution;
  runtimeInput: RuntimeRunAgentInput;
  apiUrl: string;
  canonicalRunId: string;
  projectId: string;
  authToken: string;
  terminalToken: string;
  createResponse: (
    cursor: { latestEventId: number; latestExternalEventSequence: number },
  ) => Promise<Response>;
  cleanup: () => Promise<void>;
}): Promise<Response> {
  const { execution } = input;
  const key = `${input.projectId}:${input.runtimeInput.runId}`;
  const nativeRecovery = nativeRecoveryExecutions.get(execution);
  if (nativeRecovery) await nativeRecovery.assertCurrentOwnership();
  let prior = executions.get(key);
  if (prior && prior.attempt !== execution.receipt.dispatchAttemptId && nativeRecovery) {
    await prior.retired;
    await nativeRecovery.assertCurrentOwnership();
    if (executions.get(key) === prior) executions.delete(key);
    prior = executions.get(key);
  }
  if (prior) {
    if (
      prior.attempt !== execution.receipt.dispatchAttemptId ||
      prior.requestHash !== execution.receipt.requestHash
    ) {
      throw new ControlPlaneRequestError(409, "A detached execution already owns this run");
    }
    try {
      return acceptedResponse(await prior.acceptance);
    } finally {
      if (prior.runtimeInput !== input.runtimeInput) await input.cleanup();
    }
  }
  for (const [id, owned] of executions) {
    if (!owned.active && owned.expiresAt <= now()) executions.delete(id);
  }
  if (executions.size >= 10_000) throw new Error("Detached execution capacity is unavailable");
  // A lost response or even a 503 from the API can follow durable acceptance.
  // Only release the dispatch when the transport never reached its send boundary.
  let active = true;
  let reachedTransport = false;
  const fetch = createVeryfrontApiOriginBoundOutboundFetch(input.apiUrl, undefined, () => {
    if (!active) throw new Error("Detached execution is no longer active");
    reachedTransport = true;
  });
  const base = `${input.apiUrl.replace(/\/$/, "")}/runs/${encodePath(input.canonicalRunId)}`;
  let current = false;
  let deadline = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let renewalTimer: ReturnType<typeof setTimeout> | undefined;
  const outcome: Outcome = {
    finished: false,
    failed: false,
    finalText: "",
    restoredTextComplete: false,
    textBlock: undefined,
    output: { present: false },
    cancel: undefined,
    paused: () => false,
    assertCurrent: () => {
      if (!active || !current || monotonicNow() >= deadline) {
        throw new Error(
          "Detached execution lease expired",
        );
      }
    },
  };
  outcomes.set(input.runtimeInput, outcome);
  const stop = () => {
    active = false;
    if (expiryTimer !== undefined) unschedule(expiryTimer);
    if (renewalTimer !== undefined) unschedule(renewalTimer);
  };
  const lose = () => {
    if (!active) return;
    current = false;
    stop();
    outcome.cancel?.();
  };
  const heartbeat = async (accept: boolean) => {
    const started = monotonicNow();
    const response = await fetch(`${base}/heartbeats`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${execution.renewalToken}`,
        ...(accept ? { "X-Veryfront-Run-Dispatch-Acceptance": "true" } : {}),
      },
      body: '{"lease_duration_seconds":60}',
      signal: timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Detached execution lease was not accepted");
    }
    const receipt = readHeartbeat(await response.json());
    const remaining = min(parseDate(receipt.expires_at), execution.expiresAtSeconds * 1000) -
      now() - (monotonicNow() - started);
    if (
      !active || receipt.run_id !== input.canonicalRunId || remaining <= 0 ||
      (!accept && monotonicNow() >= deadline)
    ) {
      throw new Error("Detached execution lease expired");
    }
    current = true;
    deadline = monotonicNow() + remaining;
    if (expiryTimer !== undefined) unschedule(expiryTimer);
    if (renewalTimer !== undefined) unschedule(renewalTimer);
    expiryTimer = scheduleWithRequestContext(lose, remaining);
    renewalTimer = scheduleWithRequestContext(() => {
      void heartbeat(false).catch(lose);
    }, min(20_000, remaining / 2));
  };
  const tryFinalize = async (body: unknown) => {
    try {
      const response = await fetch(`${base}/finalize`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${input.authToken}`,
          "X-Veryfront-Run-Terminal-Token": input.terminalToken,
          "Idempotency-Key": `detached-finalize:${execution.receipt.dispatchAttemptId}`,
        },
        body: privateJsonStringify(body),
        signal: timeout(min(15_000, max(1, deadline - monotonicNow()))),
      });
      await response.body?.cancel();
      if (response.ok) return true;
      if (response.status < 500 && response.status !== 408 && response.status !== 429) {
        throw new ControlPlaneRequestError(response.status, "Detached finalization was refused");
      }
    } catch (error) {
      if (error instanceof ControlPlaneRequestError) throw error;
    }
    return false;
  };
  const finalize = async () => {
    if (outcome.paused()) return;
    if (!current || monotonicNow() >= deadline) {
      throw new Error("Detached execution no longer owns finalization");
    }
    const body = outcome.finished && !outcome.failed
      ? {
        status: "completed",
        final_text: outcome.finalText,
        ...(outcome.output.present ? { output: outcome.output.value } : {}),
      }
      : {
        status: "failed",
        error: { code: "AGENT_EXECUTION_FAILED", message: "Agent execution failed" },
      };
    while (active && current && monotonicNow() < deadline) {
      if (outcome.paused()) return;
      if (await tryFinalize(body)) return;
      if (!active || !current || monotonicNow() >= deadline) break;
      await new Promise<void>((resolve) =>
        scheduleWithRequestContext(resolve, min(100, max(1, deadline - monotonicNow())))
      );
    }
    throw new Error("Detached execution lost finalization ownership");
  };
  const retired = createPrivateDeferred<void>();
  void chainPrivatePromise(retired.promise, () => {}, () => {});
  const owned: OwnedExecution = {
    attempt: execution.receipt.dispatchAttemptId,
    runtimeInput: input.runtimeInput,
    requestHash: execution.receipt.requestHash,
    active: true,
    expiresAt: execution.expiresAtSeconds * 1000,
    acceptance: Promise.resolve(""),
    retired: retired.promise,
  };
  executions.set(key, owned);
  owned.acceptance = (async () => {
    try {
      try {
        await heartbeat(true);
      } catch {
        throw reachedTransport
          ? new ControlPlaneRequestError(502, "Detached execution acceptance was not confirmed")
          : new ControlPlaneRequestError(503, "Detached execution was not dispatched");
      }
      // Acceptance itself records native facts. Read their durable cutoff before
      // the first model-context append; an assumed zero cursor is not replay authority.
      const snapshot = await fetch(`${base}/snapshot`, {
        headers: { authorization: `Bearer ${input.authToken}` },
        signal: timeout(min(15_000, max(1, deadline - monotonicNow()))),
      });
      if (!snapshot.ok) {
        await snapshot.body?.cancel();
        throw new Error("Detached event cursor is unavailable");
      }
      const cursor = readSnapshot(await snapshot.json());
      outcome.assertCurrent();
      const response = await input.createResponse({
        latestEventId: cursor.after_event_id,
        latestExternalEventSequence: execution.latestExternalEventSequence,
      });
      const body: ReadableStream<Uint8Array> | null = apply(responseBody, response, []);
      const status: number = apply(responseStatus, response, []);
      if (status < 200 || status >= 300 || !body) {
        throw new Error("Detached agent execution did not start");
      }
      const reader = getPrivateStreamReader(body);
      try {
        outcome.assertCurrent();
      } catch (error) {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
        throw error;
      }
      // The existing runtime writer persists events and tool admissions. This
      // reader retains presentation ownership; it is not an event persistence proxy.
      void (async () => {
        try {
          try {
            while (true) {
              const next = await reader.read();
              if (next.done) break;
            }
          } catch {
            outcome.failed = true;
            outcome.cancel?.();
          }
          if (current && active) await finalize();
        } catch {
          outcome.cancel?.();
        } finally {
          stop();
          owned.active = false;
          outcome.finalText = "";
          outcome.output = { present: false };
          reader.releaseLock();
          try {
            await input.cleanup();
          } finally {
            retired.resolve();
          }
        }
      })().catch(() => {});
      return privateJsonStringify({
        accepted: true,
        runId: input.runtimeInput.runId,
        dispatchAttemptId: execution.receipt.dispatchAttemptId,
      });
    } catch (error) {
      outcome.failed = true;
      if (current && active) await finalize().catch(() => {});
      lose();
      owned.active = false;
      outcome.finalText = "";
      outcome.output = { present: false };
      try {
        await input.cleanup();
      } finally {
        if (!reachedTransport && executions.get(key) === owned) executions.delete(key);
        retired.resolve();
      }
      throw error;
    }
  })();
  return acceptedResponse(await owned.acceptance);
}

function scheduleWithRequestContext(
  callback: () => void,
  delayMs: number,
): ReturnType<typeof setTimeout> {
  return captureRequestContext()(() => schedule(callback, delayMs));
}
