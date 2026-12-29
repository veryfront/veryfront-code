import { PrivateUint8Array } from "#veryfront/security/private-bytes.ts";
import { createPrivateDeferred } from "#veryfront/security/private-promise.ts";
import { enqueuePrivateStream } from "#veryfront/security/private-stream.ts";

/** An in-process marker fences checkpoint publication behind the stream consumer.
 * Marker identity stays private; bytes from project code cannot acknowledge it. */
export function createRecoveryStreamBarrier(signal: AbortSignal) {
  let pending: { marker: Uint8Array; resolve: () => void } | undefined;
  return {
    async drain(controller: ReadableStreamDefaultController<Uint8Array>) {
      signal.throwIfAborted();
      if (pending) throw new Error("Recovery stream barrier is already pending");
      const completion = createPrivateDeferred<void>();
      const marker = new PrivateUint8Array(0);
      const abort = () => completion.reject(signal.reason);
      pending = { marker, resolve: () => completion.resolve() };
      signal.addEventListener("abort", abort, { once: true });
      try {
        enqueuePrivateStream(controller, marker);
        await completion.promise;
        signal.throwIfAborted();
      } finally {
        signal.removeEventListener("abort", abort);
        pending = undefined;
      }
    },
    consume(chunk: Uint8Array) {
      if (!pending || chunk !== pending.marker) return false;
      pending.resolve();
      return true;
    },
  };
}
