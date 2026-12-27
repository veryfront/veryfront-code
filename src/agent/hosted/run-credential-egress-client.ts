import { MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES } from "../conversation/run-event-limits.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import type {
  ExecutorCallOptions,
  ExecutorChannel,
  ExecutorOperation,
} from "../executor/channel.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import { PrivateUint8Array } from "#veryfront/security/private-bytes.ts";
import { privateJsonParse } from "#veryfront/security/private-json.ts";
import {
  createPrivateTextDecoder,
  privateTextCharCodeAt,
} from "#veryfront/security/private-text.ts";
import {
  cancelPrivateStream,
  createPrivateReadableStream,
  getPrivateStreamReader,
} from "#veryfront/security/private-stream.ts";
import {
  addAbortSignalListenerOnce,
  isAbortSignalAborted,
  removeAbortSignalListener,
  throwIfAbortSignalAborted,
} from "#veryfront/platform/compat/abort-signal.ts";

const BODY_CHUNK_CHARS = 32 * 1024;
const slice = String.prototype.slice;
const decode = atob;
const NativeAbortController = AbortController;
const NativeHeaders = Headers;
const NativeResponse = Response;
const apply = Reflect.apply;
const hasOwn = Object.hasOwn;
const setHeader = Headers.prototype.set;
const signalGetter = Object.getOwnPropertyDescriptor(AbortController.prototype, "signal")!.get!;
const abortController = AbortController.prototype.abort;

export interface RunEgressReply {
  readonly status: number;
  readonly body: ReadableStream<Uint8Array> | null;
}

export async function readRunReply({ body }: RunEgressReply): Promise<unknown> {
  if (!body) return undefined;
  const reader = getPrivateStreamReader(body);
  try {
    const decoder = createPrivateTextDecoder("utf-8", { fatal: true });
    let text = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return privateJsonParse(text + decoder.decode());
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    await reader.cancel();
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export interface RunStopTransport {
  readonly expiresAt: number | undefined;
  readStatus(signal: AbortSignal): Promise<RunEgressReply>;
  acknowledgeCancellation(signal: AbortSignal): Promise<RunEgressReply>;
  acknowledgePause(signal: AbortSignal): Promise<RunEgressReply>;
}

/** Only fixed operations cross the installed application boundary. */
export function createExecutorRunStopTransport(
  channel: Pick<ExecutorChannel, "stream">,
  expiresAt: number | null,
): RunStopTransport {
  return Object.freeze({
    expiresAt: expiresAt ?? undefined,
    readStatus: (signal: AbortSignal) =>
      readEgressReply(channel, "run.cancellation-status", { signal }),
    acknowledgeCancellation: (signal: AbortSignal) =>
      readEgressReply(channel, "run.cancellation-ack", { signal }),
    acknowledgePause: (signal: AbortSignal) =>
      readEgressReply(channel, "run.pause-ack", { signal }),
  });
}

export type RunStepKind = "task-child-start" | "workflow-node-start" | "workflow-node-finish";

type RunWrite<Endpoint extends string> = (
  endpoint: Endpoint,
  body: string,
  signal: AbortSignal,
  observationDigest?: string,
  stepKind?: RunStepKind,
) => Promise<RunEgressReply>;

type EventEndpoint = "events" | "embedding-contexts";
export type RunEventAppend = RunWrite<EventEndpoint>;
export type RunHostWrite = RunWrite<EventEndpoint | "task-child">;

/** One body registry per installed executor. The broker pulls each large append once. */
export function createExecutorRunEventTransport(channel: Pick<ExecutorChannel, "stream">) {
  const bodies = createPrivateMap<number, string>();
  let nextId = 0;
  const bodyOperation: ExecutorOperation = {
    mode: "stream",
    async *handle(id, context) {
      if (typeof id !== "number") throw unavailable();
      const body = bodies.get(id);
      if (!body) throw unavailable();
      bodies.delete(id);
      for (let offset = 0; offset < body.length; offset += BODY_CHUNK_CHARS) {
        throwIfAbortSignalAborted(context.signal);
        yield apply(slice, body, [offset, offset + BODY_CHUNK_CHARS]) as string;
      }
    },
  };
  const append: RunHostWrite = async (endpoint, body, signal, observationDigest, stepKind) => {
    if (endpoint !== "events" && endpoint !== "embedding-contexts" && endpoint !== "task-child") {
      throw unavailable();
    }
    const routeId = `run.${endpoint}`;
    // Even six JSON bytes per UTF-16 unit fit inline for small appends.
    if (body.length <= 128 * 1024) {
      return await readEgressReply(channel, routeId, { body, signal, observationDigest, stepKind });
    }
    const bytes = utf8ByteLength(body, MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES);
    if (bytes > MAX_CONVERSATION_RUN_EVENT_APPEND_REQUEST_BYTES) throw unavailable();
    const id = ++nextId;
    bodies.set(id, body);
    try {
      return await readEgressReply(channel, routeId, {
        bodyRef: { id, bytes },
        signal,
        observationDigest,
        stepKind,
      });
    } finally {
      bodies.delete(id);
    }
  };
  return Object.freeze({ append, bodyOperation });
}

const headSchema = defineSchema((v) =>
  v.object({
    type: v.literal("head"),
    status: v.number().int().min(200).max(599).refine((value) => value < 300 || value >= 400),
    contentType: v.string().max(8192).nullable(),
  }).strict()
);
const dataSchema = defineSchema((v) =>
  v.object({
    type: v.literal("data"),
    base64: v.string().min(4).max(21848).regex(
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
    ),
  }).strict()
);
const unavailable = () => new Error("Run credential egress unavailable");

type RunEgressOptions = ExecutorCallOptions & {
  body?: string;
  /** SHA-256 suffix of the runtime observation retry key. */
  observationDigest?: string;
};

/**
 * Internal executor transport for a host-admitted route. No URL, headers or credential
 * enters this interface. The broker must explicitly register vf.egress; there is no
 * direct-fetch fallback. Installed stop operations consume the private stream directly.
 */
export async function requestRunCredentialEgress(
  channel: Pick<ExecutorChannel, "stream">,
  routeId: string,
  options: RunEgressOptions = {},
): Promise<Response> {
  const { status, headers, body } = await readEgressReply(channel, routeId, options);
  try {
    return new NativeResponse(body, { status, headers });
  } catch {
    if (body) await cancelPrivateStream(body);
    throw unavailable();
  }
}

// Even the original Node Response constructor consults the current global
// ReadableStream. Keep authoritative stop decisions off that construction path.
async function readEgressReply(
  channel: Pick<ExecutorChannel, "stream">,
  routeId: string,
  options: RunEgressOptions & { bodyRef?: { id: number; bytes: number }; stepKind?: RunStepKind },
) {
  const cancellation = new NativeAbortController();
  const local: AbortSignal = apply(signalGetter, cancellation, []);
  const callerSignal = hasOwn(options, "signal") ? options.signal : undefined;
  const signal = callerSignal ? joinPrivateAbortSignals(callerSignal, local) : local;
  let iterator: ReturnType<ExecutorChannel["stream"]> | undefined;
  let onAbort = () => {};
  let finished = false;
  const finish = async (abort: boolean) => {
    if (finished) return;
    finished = true;
    removeAbortSignalListener(signal, onAbort);
    if (abort) apply(abortController, cancellation, []);
    try {
      await iterator?.return?.();
    } catch { /* Channel errors cannot escape cleanup. */ }
  };
  try {
    throwIfAbortSignalAborted(signal);
    const bodyText = hasOwn(options, "body") ? options.body : undefined;
    const bodyRef = hasOwn(options, "bodyRef") ? options.bodyRef : undefined;
    const observationDigest = hasOwn(options, "observationDigest")
      ? options.observationDigest
      : undefined;
    const stepKind = hasOwn(options, "stepKind") ? options.stepKind : undefined;
    const timeoutMs = hasOwn(options, "timeoutMs") ? options.timeoutMs : undefined;
    iterator = channel.stream("vf.egress", {
      routeId,
      ...(bodyRef === undefined ? {} : { bodyRef }),
      ...(bodyText === undefined ? {} : { body: bodyText }),
      ...(stepKind === undefined ? {} : { stepKind }),
      ...(observationDigest === undefined ? {} : { observationDigest }),
    }, { signal, timeoutMs });
    const first = await iterator.next();
    throwIfAbortSignalAborted(signal);
    const head = headSchema().safeParse(first.value);
    if (first.done || !head.success) throw unavailable();
    const headers = new NativeHeaders();
    if (head.data.contentType !== null) {
      apply(setHeader, headers, ["content-type", head.data.contentType]);
    }
    const init = { status: head.data.status, headers };
    if (head.data.status === 204 || head.data.status === 205) {
      if (!(await iterator.next()).done) throw unavailable();
      throwIfAbortSignalAborted(signal);
      await finish(false);
      return { ...init, body: null };
    }
    let bytes = 0;
    const body = createPrivateReadableStream<Uint8Array>({
      start(controller) {
        onAbort = () => {
          controller.error(unavailable());
          void finish(true);
        };
        addAbortSignalListenerOnce(signal, onAbort);
        if (isAbortSignalAborted(signal)) onAbort();
      },
      async pull(controller) {
        try {
          throwIfAbortSignalAborted(signal);
          const next = await iterator!.next();
          throwIfAbortSignalAborted(signal);
          if (next.done) {
            await finish(false);
            controller.close();
            return;
          }
          const data = dataSchema().safeParse(next.value);
          if (!data.success) throw unavailable();
          const binary = decode(data.data.base64);
          bytes += binary.length;
          if (binary.length > 16 * 1024 || bytes > 32 * 1024 * 1024) throw unavailable();
          const chunk = new PrivateUint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) chunk[i] = privateTextCharCodeAt(binary, i);
          controller.enqueue(chunk);
        } catch {
          controller.error(unavailable());
          await finish(true);
        }
      },
      async cancel() {
        await finish(true);
      },
    }, { highWaterMark: 0 });
    return { ...init, body };
  } catch {
    await finish(true);
    throw unavailable();
  }
}
