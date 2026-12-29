import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { createRecoveryStreamBarrier } from "./recovery-stream-barrier.ts";
import { createPrivateReadableStream } from "#veryfront/security/private-stream.ts";

it("only the exact queued marker acknowledges a recovery stream barrier", async () => {
  const abort = new AbortController();
  const barrier = createRecoveryStreamBarrier(abort.signal);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const reader = createPrivateReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  }).getReader();
  let completed = false;
  const pending = barrier.drain(controller).then(() => {
    completed = true;
  });
  assertEquals(barrier.consume(new Uint8Array(0)), false);
  await Promise.resolve();
  assertEquals(completed, false);
  const marker = (await reader.read()).value!;
  assertEquals(barrier.consume(marker), true);
  await pending;
  assertEquals(completed, true);
  assertEquals(barrier.consume(marker), false);
  const cancelled = barrier.drain(controller);
  abort.abort(new Error("Synthetic cancellation"));
  await assertRejects(() => cancelled, Error, "Synthetic cancellation");
  assertEquals(barrier.consume((await reader.read()).value!), false);
  await reader.cancel();
  reader.releaseLock();
});
