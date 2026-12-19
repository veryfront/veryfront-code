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

import {
  forgetReceivedVeryfrontCloudCatalog,
  type VeryfrontCloudCatalogScopeKey,
  withVeryfrontCloudCatalogScope,
} from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import type { ExecutorCallOptions, ExecutorChannel } from "../executor/channel.ts";
import type { HostManagedModel, HostModelProvider } from "../runtime/host-model-resolver.ts";
import {
  type AgentModelRuntimeResolver,
  registerModelRuntimeResolverCatalog,
  registerModelRuntimeResolverRevoker,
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
  | { op: "route"; model?: string }
  | { op: "request"; ref: string; modelId: string; operation: string; input: JsonValue }
  | { op: "cancel"; ref: string }
  | { op: "stream-open"; modelId: string; input: JsonValue }
  | { op: "stream-read"; streamId: string }
  | { op: "stream-close"; streamId: string };

type CallHost = (call: HostAgentModelCall) => Promise<unknown>;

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
function createHostCallChannel(callHost: CallHost, modelId: string): ExecutorChannel {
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
      const answer = readRecord(
        await settleUnlessAborted(
          callHost({ op: "request", ref, modelId, operation, input }),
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
    const opened = readRecord(await callHost({ op: "stream-open", modelId, input }));
    const streamId = readString(opened, "streamId");
    let ended = false;
    try {
      while (true) {
        signal.throwIfAborted();
        const frame = readRecord(
          await settleUnlessAborted(callHost({ op: "stream-read", streamId }), signal),
        );
        if (frame.done === true) {
          ended = true;
          return;
        }
        yield frame.value as JsonValue;
      }
    } finally {
      if (!ended) void callHost({ op: "stream-close", streamId }).catch(() => {});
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

/**
 * Build the provider the worker script enables. `callHost` sends one message
 * to the model service of the running request's host.
 */
export function createWorkerHostModelProvider(
  callHost: (call: HostAgentModelCall) => Promise<unknown>,
): HostModelProvider {
  return async ({ model }): Promise<HostManagedModel | undefined> => {
    const routed = readRecord(
      await callHost(
        model === undefined ? { op: "route" } : {
          op: "route",
          model,
        },
      ),
    );
    if (routed.managed !== true) return undefined;
    const modelId = readString(routed, "modelId");
    const allowedModelIds = new Set([modelId]);
    const channel = createHostCallChannel(callHost, modelId);
    const managed = await createExecutorModelRuntimeResolver({ channel, allowedModelIds });
    // The host loaded the served catalog with the request's credentials and
    // returns only this model's facts. Without them reads use protocol defaults.
    let catalogKey: VeryfrontCloudCatalogScopeKey | undefined;
    try {
      catalogKey = await loadExecutorModelCatalog({ channel, allowedModelIds });
    } catch {
      catalogKey = undefined;
    }
    const resolver: AgentModelRuntimeResolver = (id) => managed(id);
    registerModelRuntimeResolverCatalog(resolver, {
      load: () => Promise.resolve(),
      read: (fn) => catalogKey ? withVeryfrontCloudCatalogScope(catalogKey, fn) : fn(),
    });
    registerModelRuntimeResolverRevoker(resolver, () => {
      revokeModelRuntimeResolver(managed);
      if (catalogKey) forgetReceivedVeryfrontCloudCatalog(catalogKey);
      catalogKey = undefined;
    });
    return { modelId, resolver };
  };
}
