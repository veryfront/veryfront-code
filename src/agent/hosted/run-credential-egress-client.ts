import type { ExecutorCallOptions, ExecutorChannel } from "../executor/channel.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { joinPrivateAbortSignals } from "#veryfront/security/private-abort.ts";
import { PrivateUint8Array } from "#veryfront/security/private-bytes.ts";
import { privateTextCharCodeAt } from "#veryfront/security/private-text.ts";
import {
  cancelPrivateStream,
  createPrivateReadableStream,
} from "#veryfront/security/private-stream.ts";
import {
  addAbortSignalListenerOnce,
  isAbortSignalAborted,
  removeAbortSignalListener,
  throwIfAbortSignalAborted,
} from "#veryfront/platform/compat/abort-signal.ts";

const decode = atob;
const NativeAbortController = AbortController;
const NativeHeaders = Headers;
const NativeResponse = Response;
const apply = Reflect.apply;
const hasOwn = Object.hasOwn;
const setHeader = Headers.prototype.set;
const signalGetter = Object.getOwnPropertyDescriptor(AbortController.prototype, "signal")!.get!;
const abortController = AbortController.prototype.abort;

export interface RunStopReply {
  readonly status: number;
  readonly body: ReadableStream<Uint8Array> | null;
}

export interface RunStopTransport {
  readonly expiresAt: number | undefined;
  readStatus(signal: AbortSignal): Promise<RunStopReply>;
  acknowledgeCancellation(signal: AbortSignal): Promise<RunStopReply>;
  acknowledgePause(signal: AbortSignal): Promise<RunStopReply>;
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
  options: RunEgressOptions,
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
    const observationDigest = hasOwn(options, "observationDigest")
      ? options.observationDigest
      : undefined;
    const timeoutMs = hasOwn(options, "timeoutMs") ? options.timeoutMs : undefined;
    iterator = channel.stream("vf.egress", {
      routeId,
      ...(bodyText === undefined ? {} : { body: bodyText }),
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
