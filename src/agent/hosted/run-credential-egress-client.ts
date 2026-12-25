import type { ExecutorCallOptions, ExecutorChannel } from "../executor/channel.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";

export interface RunStopTransport {
  readonly expiresAt: number | undefined;
  readStatus(signal: AbortSignal): Promise<Response>;
  acknowledgeCancellation(signal: AbortSignal): Promise<Response>;
  acknowledgePause(signal: AbortSignal): Promise<Response>;
}

/** Only fixed operations cross the installed application boundary. */
export function createExecutorRunStopTransport(
  channel: Pick<ExecutorChannel, "stream">,
  expiresAt: number | null,
): RunStopTransport {
  return Object.freeze({
    expiresAt: expiresAt ?? undefined,
    readStatus: (signal: AbortSignal) =>
      requestRunCredentialEgress(channel, "run.cancellation-status", { signal }),
    acknowledgeCancellation: (signal: AbortSignal) =>
      requestRunCredentialEgress(channel, "run.cancellation-ack", { signal }),
    acknowledgePause: (signal: AbortSignal) =>
      requestRunCredentialEgress(channel, "run.pause-ack", { signal }),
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

/**
 * Internal executor transport for a host-admitted route. No URL, headers or credential
 * enters this interface. The broker must explicitly register vf.egress; there is no
 * direct-fetch fallback. This adapter does not activate credential-free run contexts.
 */
export async function requestRunCredentialEgress(
  channel: Pick<ExecutorChannel, "stream">,
  routeId: string,
  options: ExecutorCallOptions & { body?: string } = {},
): Promise<Response> {
  const cancellation = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, cancellation.signal])
    : cancellation.signal;
  let iterator: ReturnType<ExecutorChannel["stream"]> | undefined;
  let onAbort = () => {};
  let finished = false;
  const finish = async (abort: boolean) => {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", onAbort);
    if (abort) cancellation.abort();
    try {
      await iterator?.return?.();
    } catch { /* Channel errors cannot escape cleanup. */ }
  };
  try {
    signal.throwIfAborted();
    iterator = channel.stream("vf.egress", {
      routeId,
      ...(options.body === undefined ? {} : { body: options.body }),
    }, { signal, timeoutMs: options.timeoutMs });
    const first = await iterator.next();
    signal.throwIfAborted();
    const head = headSchema().safeParse(first.value);
    if (first.done || !head.success) throw unavailable();
    const headers = new Headers();
    if (head.data.contentType !== null) headers.set("content-type", head.data.contentType);
    const init = { status: head.data.status, headers };
    if (head.data.status === 204 || head.data.status === 205) {
      if (!(await iterator.next()).done) throw unavailable();
      signal.throwIfAborted();
      await finish(false);
      return new Response(null, init);
    }
    let bytes = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        onAbort = () => {
          controller.error(unavailable());
          void finish(true);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      },
      async pull(controller) {
        try {
          signal.throwIfAborted();
          const next = await iterator!.next();
          signal.throwIfAborted();
          if (next.done) {
            await finish(false);
            controller.close();
            return;
          }
          const data = dataSchema().safeParse(next.value);
          if (!data.success) throw unavailable();
          const binary = atob(data.data.base64);
          bytes += binary.length;
          if (binary.length > 16 * 1024 || bytes > 32 * 1024 * 1024) throw unavailable();
          controller.enqueue(Uint8Array.from(binary, (character) => character.charCodeAt(0)));
        } catch {
          controller.error(unavailable());
          await finish(true);
        }
      },
      async cancel() {
        await finish(true);
      },
    }, { highWaterMark: 0 });
    return new Response(body, init);
  } catch {
    await finish(true);
    throw unavailable();
  }
}
