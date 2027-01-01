/**
 * Worker side of host-managed models.
 *
 * An agent that runs inside a project worker asks the worker's host to route
 * its model and to make its model calls. The calls use the managed model
 * operations of `executor-model-bridge.ts`, carried over the worker's host
 * service calls instead of an executor channel: a unary operation is one host
 * call, and a stream is opened once and then read one frame per host call.
 *
 * @module agent/hosted/worker-model-bridge
 */

import "#veryfront/agent/runtime/agent-code-required.ts";
import { deserializeWorkerError } from "#veryfront/security/sandbox/worker-error-boundary.ts";
import {
  forgetReceivedVeryfrontCloudCatalog,
  registerReceivedCatalogScopeForModel,
  type VeryfrontCloudCatalogScopeKey,
  withVeryfrontCloudCatalogScope,
} from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import type { ConversationRunChunkMirror } from "../conversation/run-chunk-mirror.ts";
import type { ConversationRunMirrorSnapshot } from "../conversation/run-mirror.ts";
import type { ExecutorCallOptions, ExecutorChannel } from "../executor/channel.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import type {
  ApplicationInferenceFinalizeStatus,
  HostApplicationInferenceAdmitter,
  PrivateApplicationInferenceRuntime,
} from "../runtime/application-inference-admission.ts";
import { createApplicationInferenceRuntimeAdmission } from "../runtime/host-application-inference-admitter.ts";
import type { HostManagedModel, HostModelProvider } from "../runtime/host-model-resolver.ts";
import {
  type AgentModelRuntimeResolver,
  registerModelRuntimeResolverCatalog,
  registerModelRuntimeResolverRevoker,
  registerModelRuntimeResolverRoute,
  revokeModelRuntimeResolver,
} from "../runtime/model-transport.ts";
import {
  createExecutorModelRuntimeResolver,
  loadExecutorModelCatalog,
} from "./executor-model-bridge.ts";

/** Name of the host service a project worker calls for model operations. */
export const HOST_AGENT_MODEL_SERVICE = "agent-model";

/** Unary managed model operations a project worker may ask its host to run. */
export const HOST_AGENT_MODEL_UNARY_OPERATIONS = [
  "model.metadata",
  "model.catalog",
  "model.prepare",
  "model.reconcile",
  "model.generate",
] as const;

/** The one streamed managed model operation. */
export const HOST_AGENT_MODEL_STREAM_OPERATION = "model.stream";

/** One message from a project worker to the model service of its host. */
export type HostAgentModelCall =
  | { op: "route"; model?: string; admissionId?: string }
  | {
    op: "request";
    ref: string;
    modelId: string;
    operation: string;
    input: JsonValue;
    admissionId?: string;
  }
  | { op: "cancel"; ref: string }
  | { op: "stream-open"; modelId: string; input: JsonValue; admissionId?: string }
  | { op: "admit"; agentId: string; model?: string }
  | { op: "finish"; admissionId: string; status: ApplicationInferenceFinalizeStatus }
  | { op: "stream-read"; streamId: string }
  | { op: "stream-close"; streamId: string }
  | { op: "record"; admissionId: string; chunks: JsonValue[] }
  | { op: "record-flush"; admissionId: string };

type CallHost = (call: HostAgentModelCall) => Promise<unknown>;

/**
 * Host calls one request may have in flight for model work. The rest of the
 * per-request host call budget stays free for the calls that end work:
 * cancelling an operation, closing a stream and finishing a run.
 */
export const MAX_HOST_AGENT_MODEL_WORK_CALLS = 12;

/** Chunks of a run's stream one `record` call may carry. */
export const MAX_HOST_AGENT_MODEL_RECORD_CHUNKS = 64;

/** Whether `call` ends work on the host instead of starting or continuing it. */
export function isHostAgentModelControlCall(call: HostAgentModelCall): boolean {
  return call.op === "cancel" || call.op === "stream-close" || call.op === "finish" ||
    call.op === "record-flush";
}

function readRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid host model service answer");
  }
  return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = Object.hasOwn(record, key) ? record[key] : undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError("Invalid host model service answer");
  }
  return value;
}

/** Read the answer to a model operation, or throw the failure the host explained. */
function readOperationAnswer(value: unknown): Record<string, unknown> {
  const answer = readRecord(value);
  if (Object.hasOwn(answer, "error")) throw deserializeWorkerError(answer.error);
  return answer;
}

/** Reject as soon as `signal` aborts; the host is told separately. */
function settleUnlessAborted<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new DOMException("Aborted", "AbortError"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** The managed model operations of one routed model, as an executor channel. */
function createHostCallChannel(
  callHost: CallHost,
  modelId: string,
  admissionId?: string,
): ExecutorChannel {
  const admitted = admissionId === undefined ? {} : { admissionId };
  const never = new AbortController().signal;
  const open = new Promise<never>(() => {});

  async function request(
    operation: string,
    input: JsonValue,
    options?: ExecutorCallOptions,
  ): Promise<JsonValue> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const ref = crypto.randomUUID();
    const cancel = () => void callHost({ op: "cancel", ref }).catch(() => {});
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const answer = readOperationAnswer(
        await settleUnlessAborted(
          callHost({ op: "request", ref, modelId, operation, input, ...admitted }),
          signal,
        ),
      );
      return (Object.hasOwn(answer, "value") ? answer.value : null) as JsonValue;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  async function* readFrames(
    operation: string,
    input: JsonValue,
    signal: AbortSignal,
  ): AsyncGenerator<JsonValue, void, undefined> {
    if (operation !== HOST_AGENT_MODEL_STREAM_OPERATION) {
      throw new TypeError("Unknown managed model stream operation");
    }
    signal.throwIfAborted();
    const opened = readRecord(await callHost({ op: "stream-open", modelId, input, ...admitted }));
    const streamId = readString(opened, "streamId");
    let ended = false;
    // The abort may arrive while no read is waiting, so the host is told from
    // a listener that lives as long as the stream is open.
    const close = () => {
      if (ended) return;
      ended = true;
      void callHost({ op: "stream-close", streamId }).catch(() => {});
    };
    signal.addEventListener("abort", close, { once: true });
    try {
      while (true) {
        signal.throwIfAborted();
        const frame = readOperationAnswer(
          await settleUnlessAborted(callHost({ op: "stream-read", streamId }), signal),
        );
        if (frame.done === true) {
          ended = true;
          return;
        }
        yield frame.value as JsonValue;
      }
    } finally {
      signal.removeEventListener("abort", close);
      close();
    }
  }

  function stream(
    operation: string,
    input: JsonValue,
    options?: ExecutorCallOptions,
  ): AsyncIterableIterator<JsonValue> {
    // A generator runs `return()` only after its read in flight settles, and an
    // idle model may never send another frame. Ending the read closes it now.
    const returned = new AbortController();
    const frames = readFrames(
      operation,
      input,
      options?.signal ? AbortSignal.any([options.signal, returned.signal]) : returned.signal,
    );
    const iterator: AsyncIterableIterator<JsonValue> = {
      [Symbol.asyncIterator]: () => iterator,
      next: () => frames.next(),
      return: async () => {
        returned.abort();
        await frames.return();
        return { done: true, value: undefined };
      },
    };
    return iterator;
  }

  return {
    ready: Promise.resolve(),
    closed: open,
    settled: open,
    signal: never,
    request,
    stream,
    close() {},
  };
}

interface RoutedModel {
  modelId: string;
  managed: AgentModelRuntimeResolver;
  catalogKey: VeryfrontCloudCatalogScopeKey | undefined;
}

/** Ask the host to route `model` and bind its managed operations. */
async function routeModel(
  callHost: CallHost,
  model: string | undefined,
  admissionId?: string,
): Promise<RoutedModel | undefined> {
  const routed = readRecord(
    await callHost({
      op: "route",
      ...(model === undefined ? {} : { model }),
      ...(admissionId === undefined ? {} : { admissionId }),
    }),
  );
  if (routed.managed !== true) return undefined;
  const modelId = readString(routed, "modelId");
  const allowedModelIds = new Set([modelId]);
  const channel = createHostCallChannel(callHost, modelId, admissionId);
  const managed = await createExecutorModelRuntimeResolver({ channel, allowedModelIds });
  // The host loaded the served catalog with the request's credentials and
  // returns only this model's facts. Without them reads use protocol defaults.
  let catalogKey: VeryfrontCloudCatalogScopeKey | undefined;
  try {
    catalogKey = await loadExecutorModelCatalog({ channel, allowedModelIds });
  } catch {
    catalogKey = undefined;
  }
  // Budget checks during the turn read the served limits from the model.
  const runtime = managed(modelId);
  if (runtime && catalogKey) registerReceivedCatalogScopeForModel(runtime, catalogKey);
  return { modelId, managed, catalogKey };
}

function releaseRoutedModel(routed: RoutedModel): void {
  revokeModelRuntimeResolver(routed.managed);
  if (routed.catalogKey) forgetReceivedVeryfrontCloudCatalog(routed.catalogKey);
  routed.catalogKey = undefined;
}

/**
 * Build the provider the worker script enables. `callHost` sends one message
 * to the model service of the running request's host.
 */
export function createWorkerHostModelProvider(
  callHost: (call: HostAgentModelCall) => Promise<unknown>,
): HostModelProvider {
  return async ({ model }): Promise<HostManagedModel | undefined> => {
    const routed = await routeModel(callHost, model);
    if (!routed) return undefined;
    const resolver: AgentModelRuntimeResolver = (id) => routed.managed(id);
    registerModelRuntimeResolverCatalog(resolver, {
      load: () => Promise.resolve(),
      read: (fn) =>
        routed.catalogKey ? withVeryfrontCloudCatalogScope(routed.catalogKey, fn) : fn(),
    });
    registerModelRuntimeResolverRevoker(resolver, () => releaseRoutedModel(routed));
    return { modelId: routed.modelId, resolver };
  };
}

/**
 * Build the admitter the worker script enables. The host decides whether a
 * run needs an admitted runtime and admits it; the runtime returned here
 * routes its model through that admission and reports the final status back.
 */
/**
 * The worker's end of a run's event recording. Chunks are sent to the host in
 * order and in batches; the host holds the run's credential and writes them.
 */
function createHostRunChunkMirror(
  callHost: CallHost,
  admissionId: string,
): ConversationRunChunkMirror {
  const queue: JsonValue[] = [];
  let pump: Promise<void> | undefined;
  let failure: { error: Error } | undefined;
  let disposed = false;
  const snapshot = (
    pendingEventCount: number,
    disabled: boolean,
  ): ConversationRunMirrorSnapshot => ({
    latestEventId: 0,
    latestExternalEventSequence: 0,
    pendingEventCount,
    consecutiveFailures: 0,
    disabled,
    hasFlushTimer: false,
    hasRetryTimer: false,
    inFlight: pump !== undefined,
  });
  const drain = async (): Promise<void> => {
    try {
      while (queue.length > 0 && !disposed) {
        const chunks = queue.splice(0, MAX_HOST_AGENT_MODEL_RECORD_CHUNKS);
        await callHost({ op: "record", admissionId, chunks });
      }
    } catch (error) {
      failure = { error: error instanceof Error ? error : new Error("Recording failed") };
      queue.length = 0;
    } finally {
      pump = undefined;
    }
  };
  return {
    handleChunk(chunk) {
      if (failure) return Promise.reject(failure.error);
      if (disposed) return Promise.resolve();
      // Only data crosses to the host.
      queue.push(JSON.parse(JSON.stringify(chunk)) as JsonValue);
      pump ??= drain();
      return Promise.resolve();
    },
    appendEvents() {
      return Promise.reject(new TypeError("A project worker records stream chunks only"));
    },
    async flush(options) {
      while (pump) await pump;
      if (failure) throw failure.error;
      options?.abortSignal?.throwIfAborted();
      const answer = readRecord(
        await settleUnlessAborted(
          callHost({ op: "record-flush", admissionId }),
          options?.abortSignal,
        ),
      );
      const flushed = snapshot(Number(answer.pendingEventCount) || 0, answer.disabled === true);
      if (typeof answer.disableReason === "string") {
        flushed.disableReason = answer.disableReason as ConversationRunMirrorSnapshot[
          "disableReason"
        ];
      }
      return flushed;
    },
    getSnapshot: () => snapshot(queue.length, failure !== undefined),
    dispose() {
      disposed = true;
      queue.length = 0;
    },
  };
}

export function createWorkerHostApplicationInferenceAdmitter(
  callHost: (call: HostAgentModelCall) => Promise<unknown>,
  /** Keeps the request open until the given work settles. */
  holdRequest?: (work: Promise<unknown>) => void,
): HostApplicationInferenceAdmitter {
  return async (agentId, model, signal) => {
    signal?.throwIfAborted();
    const answer = readRecord(
      await callHost({ op: "admit", agentId, ...(model === undefined ? {} : { model }) }),
    );
    if (answer.required !== true) return createApplicationInferenceRuntimeAdmission(false);
    if (answer.admitted !== true) return createApplicationInferenceRuntimeAdmission(true);
    const admissionId = readString(answer, "admissionId");
    const runId = readString(answer, "runId");

    const controller = new AbortController();
    const routedModels = new Map<string, RoutedModel>();
    let current: RoutedModel | undefined;
    let finished = false;
    let reportFinished = (): void => {};
    const finishedOnHost = new Promise<void>((resolve) => {
      reportFinished = resolve;
    });
    const finish = (status: ApplicationInferenceFinalizeStatus): void => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener("abort", cancel);
      controller.abort(new DOMException("Application inference run ended", "AbortError"));
      for (const routed of routedModels.values()) releaseRoutedModel(routed);
      routedModels.clear();
      current = undefined;
      void callHost({ op: "finish", admissionId, status }).catch(() => {}).then(reportFinished);
    };
    const cancel = () => finish("cancelled");
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });

    const resolver: AgentModelRuntimeResolver = (id) => routedModels.get(id)?.managed(id);
    registerModelRuntimeResolverRoute(resolver, async (configured) => {
      controller.signal.throwIfAborted();
      const routed = await routeModel(callHost, configured, admissionId);
      if (!routed) return undefined;
      if (finished) {
        releaseRoutedModel(routed);
        controller.signal.throwIfAborted();
      }
      const previous = routedModels.get(routed.modelId);
      if (previous) releaseRoutedModel(previous);
      routedModels.set(routed.modelId, routed);
      current = routed;
      return routed.modelId;
    });
    const readCatalog = <T>(fn: () => T): T =>
      current?.catalogKey ? withVeryfrontCloudCatalogScope(current.catalogKey, fn) : fn();
    registerModelRuntimeResolverCatalog(resolver, {
      load: () => Promise.resolve(),
      read: readCatalog,
    });

    const fields: PrivateApplicationInferenceRuntime = {
      runId,
      signal: controller.signal,
      runtimeOptions: {
        resolveModelRuntime: resolver,
        onStreamCompletion(completion) {
          void Promise.resolve(completion).then(() => {}, () => finish("failed"));
        },
      },
      finish,
      onAbandon: () => finish("failed"),
      prepareAgent: <T>(fn: () => T) => Promise.resolve().then(() => readCatalog(fn)),
    };
    if (answer.records === true) {
      fields.createRunChunkMirror = () => {
        // The events are flushed and the run finished after the response's
        // stream closed; the request stays open until the host heard both.
        holdRequest?.(finishedOnHost);
        return createHostRunChunkMirror(callHost, admissionId);
      };
    }
    // The same shape the host builds: callers await and return the runtime.
    const runtime = Object.assign(
      Object.create(null) as PrivateApplicationInferenceRuntime,
      fields,
    );
    defineOwnDataProperty(runtime, "then", undefined);
    return createApplicationInferenceRuntimeAdmission(true, runtime);
  };
}
