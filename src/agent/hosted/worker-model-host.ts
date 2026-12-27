/**
 * Host side of host-managed models for a project worker.
 *
 * The service routes a model and runs its managed model operations for one
 * request, in that request's async context, so every decision and call uses
 * what the request itself may use. The worker names a configured model and
 * sends neutral call data; it never receives a credential.
 *
 * @module agent/hosted/worker-model-host
 */

import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { isVeryfrontCloudEnabled } from "#veryfront/platform/cloud/resolver.ts";
import { resolveModel } from "#veryfront/provider/model-registry.ts";
import { VERYFRONT_CLOUD_MODEL_PREFIX } from "#veryfront/provider/veryfront-cloud/model-catalog.ts";
import { warmVeryfrontCloudCatalog } from "#veryfront/provider/veryfront-cloud/provider.ts";
import { defineSchema, getJsonValueSchema, type JsonValue } from "#veryfront/schemas/index.ts";
import type {
  WorkerHostServiceContext,
  WorkerHostServices,
} from "#veryfront/security/sandbox/worker-types.ts";
import type { ChatMessageMetadata, ChatUiMessageChunk } from "#veryfront/chat/protocol.ts";
import type { ConversationRunChunkMirror } from "../conversation/run-chunk-mirror.ts";
import type { ExecutorOperation, ExecutorOperationContext } from "../executor/channel.ts";
import {
  type ApplicationInferenceFinalizeStatus,
  getPrivateApplicationInferenceRuntimeOptions,
  type PrivateApplicationInferenceRuntime,
  shouldUseApplicationInferenceRuntime,
} from "../runtime/application-inference-admission.ts";
import { resolveRuntimeModel, routesDirectWithoutCatalog } from "../runtime/model-resolution.ts";
import {
  type AgentModelRuntimeResolver,
  revokeModelRuntimeResolver,
  withModelRuntimeResolverCatalog,
} from "../runtime/model-transport.ts";
import { createProjectRunInferenceModelResolver } from "../runtime/project-run-inference-credential.ts";
import { createExecutorModelBroker } from "./executor-model-bridge.ts";
import { parseExecutorModelData } from "./executor-model-schema.ts";
import {
  HOST_AGENT_MODEL_SERVICE,
  HOST_AGENT_MODEL_STREAM_OPERATION,
  HOST_AGENT_MODEL_UNARY_OPERATIONS,
  MAX_HOST_AGENT_MODEL_RECORD_CHUNKS,
} from "./worker-model-bridge.ts";
import { describeError } from "./worker-agent-host-service.ts";

/** Distinct models one request may route, unless its service allows more. */
const MAX_MODELS_PER_REQUEST = 8;

export interface HostAgentModelServiceOptions {
  maxModels?: number;
  /**
   * Given a failed call's error as the provider threw it, returns the error the
   * worker is told instead of the usual curated failure, or undefined.
   */
  explainModelFailure?: (error: unknown) => Error | undefined;
}

/** A failure the service's owner explained, whose details the worker is told. */
class ExplainedModelFailure extends Error {
  constructor(override readonly cause: Error) {
    super(cause.message);
  }
}

/** Answer with an explained failure. Any other failure stays a generic one. */
async function answerExplained(answer: () => Promise<JsonValue>): Promise<unknown> {
  try {
    return await answer();
  } catch (error) {
    if (error instanceof ExplainedModelFailure) return { error: describeError(error.cause) };
    throw error;
  }
}

/** Admitted application inference runs one request may hold. */
const MAX_ADMISSIONS_PER_REQUEST = 8;
/** Model streams one request may hold open. */
const MAX_STREAMS_PER_REQUEST = 8;
/** Unary model operations one request may have in flight. */
const MAX_REQUESTS_IN_FLIGHT = 16;
/** Upper bound of one managed model operation. The request deadline ends it sooner. */
const OPERATION_TIMEOUT_MS = 15 * 60 * 1000;

const getHostAgentModelCallSchema = defineSchema((v) => {
  const id = v.string().min(1).max(64);
  const modelId = v.string().min(1).max(256);
  return v.discriminatedUnion("op", [
    v.object({
      op: v.literal("route"),
      model: v.string().max(256).optional(),
      admissionId: id.optional(),
    }).strict(),
    v.object({
      op: v.literal("admit"),
      agentId: v.string().min(1).max(256),
      model: v.string().max(256).optional(),
    }).strict(),
    v.object({
      op: v.literal("finish"),
      admissionId: id,
      status: v.enum(["completed", "failed", "cancelled"] as const),
    }).strict(),
    v.object({
      op: v.literal("request"),
      ref: id,
      modelId,
      operation: v.enum(HOST_AGENT_MODEL_UNARY_OPERATIONS),
      input: getJsonValueSchema(),
      admissionId: id.optional(),
    }).strict(),
    v.object({ op: v.literal("cancel"), ref: id }).strict(),
    v.object({
      op: v.literal("stream-open"),
      modelId,
      input: getJsonValueSchema(),
      admissionId: id.optional(),
    }).strict(),
    v.object({ op: v.literal("stream-read"), streamId: id }).strict(),
    v.object({ op: v.literal("stream-close"), streamId: id }).strict(),
    v.object({
      op: v.literal("record"),
      admissionId: id,
      chunks: v.array(getJsonValueSchema()).min(1).max(MAX_HOST_AGENT_MODEL_RECORD_CHUNKS),
    }).strict(),
    v.object({ op: v.literal("record-flush"), admissionId: id }).strict(),
  ]);
});

/** Upper bound of the final flush of one run's recorded events. */
const RECORD_FLUSH_TIMEOUT_MS = 10_000;

interface RunRecording {
  mirror: ConversationRunChunkMirror;
  /** Chunks reach the mirror in the order the worker sent them. */
  tail: Promise<void>;
}

interface OpenStream {
  iterator: AsyncIterator<JsonValue>;
  controller: AbortController;
  reading: boolean;
}

type RunInRequestContext = <T>(fn: () => T) => T;

/**
 * Build the model service for one request. `runInRequestContext` restores the
 * request's async context: a service call arrives from a worker message,
 * outside it.
 */
export function createHostAgentModelService(
  runInRequestContext: RunInRequestContext,
  { maxModels = MAX_MODELS_PER_REQUEST, explainModelFailure }: HostAgentModelServiceOptions = {},
): WorkerHostServices[string] {
  const binding = Object.freeze({
    allocationId: "project-worker",
    generation: 1,
    invocationId: randomUUID(),
  });
  const brokers = new Map<string, ReadonlyMap<string, ExecutorOperation>>();
  const requests = new Map<string, AbortController>();
  const streams = new Map<string, OpenStream>();
  const recordings = new Map<string, RunRecording>();

  const admissions = new Map<string, PrivateApplicationInferenceRuntime>();

  // A model routed under an admitted run is called with that run's authority
  // only, so its operations are kept apart from the request's own.
  const brokerKey = (modelId: string, admissionId: string | undefined): string =>
    admissionId === undefined ? modelId : `${admissionId} ${modelId}`;
  const operationOf = (
    modelId: string,
    admissionId: string | undefined,
    name: string,
  ): ExecutorOperation => {
    const operation = brokers.get(brokerKey(modelId, admissionId))?.get(name);
    if (!operation) throw new TypeError("Managed model is not routed for this request");
    return operation;
  };
  const contextOf = (signal: AbortSignal): ExecutorOperationContext => ({
    binding,
    signal,
    deadline: Date.now() + OPERATION_TIMEOUT_MS,
  });

  // The request may be part of a project run, which pays with its own inference
  // credential. The resolver is drawn once and revoked with the request.
  let projectRun: { resolver: AgentModelRuntimeResolver | undefined } | undefined;
  const projectRunResolver = (): AgentModelRuntimeResolver | undefined => {
    projectRun ??= { resolver: createProjectRunInferenceModelResolver() };
    return projectRun.resolver;
  };

  const admissionOf = (admissionId: string): PrivateApplicationInferenceRuntime => {
    const admission = admissions.get(admissionId);
    if (!admission) throw new TypeError("Application inference run is not admitted");
    return admission;
  };

  async function route(
    model: string | undefined,
    admissionId: string | undefined,
  ): Promise<JsonValue> {
    const admission = admissionId === undefined ? undefined : admissionOf(admissionId);
    if (model?.startsWith("local/")) return { managed: false };
    // An admitted run calls with its own credential, whatever the request holds.
    const projectResolver = admission ? undefined : projectRunResolver();
    if (!admission && !projectResolver && !isVeryfrontCloudEnabled()) return { managed: false };
    let modelId: string;
    try {
      if (admission) {
        // Routed from the served catalog as the admitted run's credential sees it.
        modelId = await admission.prepareAgent(() => resolveRuntimeModel(model));
      } else if (projectResolver) {
        modelId = await withModelRuntimeResolverCatalog(
          projectResolver,
          () => resolveRuntimeModel(model),
        );
      } else {
        if (!routesDirectWithoutCatalog(model)) await warmVeryfrontCloudCatalog();
        modelId = resolveRuntimeModel(model);
      }
    } catch {
      // The worker resolves the model itself and reports the configuration error.
      return { managed: false };
    }
    if (!modelId.startsWith(VERYFRONT_CLOUD_MODEL_PREFIX)) return { managed: false };
    const key = brokerKey(modelId, admissionId);
    if (!brokers.has(key)) {
      if (brokers.size >= maxModels) {
        throw new TypeError("Too many managed models for one request");
      }
      const resolvePrivate = admission?.runtimeOptions.resolveModelRuntime ?? projectResolver;
      brokers.set(
        key,
        createExecutorModelBroker({
          resolveModelRuntime: (id) =>
            runInRequestContext(() => resolvePrivate ? resolvePrivate(id) : resolveModel(id)),
          allowedModelIds: new Set([modelId]),
          explainModelFailure: (error) => {
            const explained = explainModelFailure?.(error);
            return explained && new ExplainedModelFailure(explained);
          },
        }),
      );
    }
    return { managed: true, modelId };
  }

  async function admit(
    call: { agentId: string; model?: string },
    requestSignal: AbortSignal,
  ): Promise<JsonValue> {
    if (!shouldUseApplicationInferenceRuntime(call.model)) return { required: false };
    if (admissions.size >= MAX_ADMISSIONS_PER_REQUEST) {
      throw new TypeError("Too many application inference runs for one request");
    }
    // The run is cancelled with the request unless the worker finished it first.
    const admission = await getPrivateApplicationInferenceRuntimeOptions(
      call.agentId,
      requestSignal,
    );
    if (!admission) return { required: true, admitted: false };
    const admissionId = randomUUID();
    admissions.set(admissionId, admission);
    return {
      required: true,
      admitted: true,
      admissionId,
      runId: admission.runId,
      records: admission.createRunChunkMirror !== undefined,
    };
  }

  function finish(admissionId: string, status: ApplicationInferenceFinalizeStatus): void {
    const admission = admissions.get(admissionId);
    if (!admission) return;
    admissions.delete(admissionId);
    recordings.get(admissionId)?.mirror.dispose();
    recordings.delete(admissionId);
    for (const key of brokers.keys()) {
      if (key.startsWith(`${admissionId} `)) brokers.delete(key);
    }
    admission.finish(status);
  }

  // The run's events are recorded here: the worker holds no credential for it.
  function recordingOf(admissionId: string): RunRecording {
    const existing = recordings.get(admissionId);
    if (existing) return existing;
    const mirror = admissionOf(admissionId).createRunChunkMirror?.();
    if (!mirror) throw new TypeError("Application inference run records no events");
    const recording = { mirror, tail: Promise.resolve() };
    recordings.set(admissionId, recording);
    return recording;
  }

  function record(admissionId: string, chunks: readonly JsonValue[]): Promise<void> {
    const recording = recordingOf(admissionId);
    const { mirror } = recording;
    const done = recording.tail.then(async () => {
      for (const chunk of chunks) {
        await mirror.handleChunk(chunk as ChatUiMessageChunk<ChatMessageMetadata>);
      }
    });
    recording.tail = done.catch(() => {});
    return done;
  }

  async function flushRecording(
    admissionId: string,
    requestSignal: AbortSignal,
  ): Promise<JsonValue> {
    admissionOf(admissionId);
    const recording = recordings.get(admissionId);
    if (!recording) return { disabled: false, pendingEventCount: 0 };
    await recording.tail;
    const snapshot = await recording.mirror.flush({
      abortSignal: AbortSignal.any([requestSignal, AbortSignal.timeout(RECORD_FLUSH_TIMEOUT_MS)]),
      throwOnTimeoutRetry: true,
    });
    return {
      disabled: snapshot.disabled,
      pendingEventCount: snapshot.pendingEventCount,
      ...(snapshot.disableReason === undefined ? {} : { disableReason: snapshot.disableReason }),
    };
  }

  // An operation of an admitted run also ends when that run's admission does.
  const operationSignal = (
    requestSignal: AbortSignal,
    controller: AbortController,
    admissionId: string | undefined,
  ): AbortSignal =>
    AbortSignal.any([
      requestSignal,
      controller.signal,
      ...(admissionId === undefined ? [] : [admissionOf(admissionId).signal]),
    ]);

  async function request(
    call: {
      ref: string;
      modelId: string;
      operation: string;
      input: JsonValue;
      admissionId?: string;
    },
    requestSignal: AbortSignal,
  ): Promise<JsonValue> {
    const operation = operationOf(call.modelId, call.admissionId, call.operation);
    if (operation.mode !== "unary") throw new TypeError("Managed model operation is not unary");
    if (requests.has(call.ref) || requests.size >= MAX_REQUESTS_IN_FLIGHT) {
      throw new TypeError("Too many managed model operations for one request");
    }
    const controller = new AbortController();
    requests.set(call.ref, controller);
    try {
      const context = contextOf(operationSignal(requestSignal, controller, call.admissionId));
      return { value: await operation.handle(call.input, context) };
    } finally {
      requests.delete(call.ref);
    }
  }

  function openStream(
    call: { modelId: string; input: JsonValue; admissionId?: string },
    requestSignal: AbortSignal,
  ): JsonValue {
    const operation = operationOf(
      call.modelId,
      call.admissionId,
      HOST_AGENT_MODEL_STREAM_OPERATION,
    );
    if (operation.mode !== "stream") throw new TypeError("Managed model operation is not a stream");
    if (streams.size >= MAX_STREAMS_PER_REQUEST) {
      throw new TypeError("Too many managed model streams for one request");
    }
    const controller = new AbortController();
    const context = contextOf(operationSignal(requestSignal, controller, call.admissionId));
    const streamId = randomUUID();
    streams.set(streamId, {
      iterator: operation.handle(call.input, context)[Symbol.asyncIterator](),
      controller,
      reading: false,
    });
    return { streamId };
  }

  async function closeStream(streamId: string): Promise<void> {
    const stream = streams.get(streamId);
    if (!stream) return;
    streams.delete(streamId);
    stream.controller.abort();
    // A read in flight ends on the abort and runs the provider cleanup itself.
    if (!stream.reading) await stream.iterator.return?.().catch(() => {});
  }

  async function readStream(streamId: string): Promise<JsonValue> {
    const stream = streams.get(streamId);
    if (!stream || stream.reading) throw new TypeError("Managed model stream is not readable");
    stream.reading = true;
    try {
      const next = await stream.iterator.next();
      if (!next.done) return { done: false, value: next.value };
      streams.delete(streamId);
      return { done: true };
    } catch (error) {
      streams.delete(streamId);
      stream.controller.abort();
      throw error;
    } finally {
      stream.reading = false;
    }
  }

  let watching = false;
  function endWithRequest(signal: AbortSignal): void {
    // One listener for the request, not one per call: a stream makes a call per frame.
    if (watching) return;
    watching = true;
    const end = () => {
      for (const streamId of streams.keys()) void closeStream(streamId);
      brokers.clear();
      revokeModelRuntimeResolver(projectRun?.resolver);
      for (const admissionId of admissions.keys()) finish(admissionId, "cancelled");
    };
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
  }

  return (payload: unknown, { signal }: WorkerHostServiceContext): Promise<unknown> => {
    endWithRequest(signal);
    return runInRequestContext(async () => {
      signal.throwIfAborted();
      const call = parseExecutorModelData(getHostAgentModelCallSchema(), payload);
      switch (call.op) {
        case "route":
          return await route(call.model, call.admissionId);
        case "admit":
          return await admit(call, signal);
        case "finish":
          finish(call.admissionId, call.status);
          return null;
        case "request":
          return await answerExplained(() => request(call, signal));
        case "cancel":
          requests.get(call.ref)?.abort();
          return null;
        case "stream-open":
          return openStream(call, signal);
        case "stream-read":
          return await answerExplained(() => readStream(call.streamId));
        case "stream-close":
          await closeStream(call.streamId);
          return null;
        case "record":
          await record(call.admissionId, call.chunks);
          return null;
        case "record-flush":
          return await flushRecording(call.admissionId, signal);
      }
    });
  };
}

/**
 * Add the model service to the host services of one request. Call it in the
 * request's async context.
 */
export function withHostAgentModelService(
  services: WorkerHostServices | undefined,
  options?: HostAgentModelServiceOptions,
): WorkerHostServices {
  return {
    ...services,
    [HOST_AGENT_MODEL_SERVICE]: createHostAgentModelService(AsyncLocalStorage.snapshot(), options),
  };
}
