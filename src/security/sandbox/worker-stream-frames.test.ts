import { assertEquals, assertRejects, assertThrows, fail } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  consumeSSRByteStream,
  copyTightSSRFrame,
  frameBuffer,
  inspectFixedUint8View,
  WORKER_SSR_OUTPUT_BYTE_LIMIT_ERROR,
  WORKER_SSR_OUTPUT_CHUNK_LIMIT_ERROR,
} from "./worker-stream-frames.ts";
import {
  MAX_WORKER_SSR_CHUNK_BYTES,
  MAX_WORKER_SSR_OUTPUT_BYTES,
  MAX_WORKER_SSR_OUTPUT_CHUNKS,
} from "./worker-types.ts";

describe("worker stream frames", () => {
  it("copies only the requested bytes of an offset route chunk", () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 4]);
    const view = inspectFixedUint8View(bytes.subarray(1, 4));
    const frame = copyTightSSRFrame(view, 1, 2);
    bytes.fill(0);
    assertEquals(new Uint8Array(frameBuffer(frame)), new Uint8Array([2, 3]));
    assertThrows(() => copyTightSSRFrame(view, 1, 3), TypeError, "Invalid isolated SSR frame");
  });

  it("rejects non-byte views and shared buffers", () => {
    assertThrows(() => inspectFixedUint8View(new Uint16Array(1)), TypeError, "non-native");
    const shared = new Uint8Array(new SharedArrayBuffer(1));
    assertThrows(() => inspectFixedUint8View(shared), TypeError, "shared byte chunk");
  });

  it("splits SSR output at the frame boundary and releases the reader", async () => {
    const bytes = new Uint8Array(MAX_WORKER_SSR_CHUNK_BYTES + 1);
    bytes[MAX_WORKER_SSR_CHUNK_BYTES] = 42;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const frames: Uint8Array[] = [];
    const total = await consumeSSRByteStream(stream, (frame) => {
      frames.push(frame);
    });
    assertEquals(total, bytes.length);
    assertEquals(frames.map((frame) => frameBuffer(frame).byteLength), [
      MAX_WORKER_SSR_CHUNK_BYTES,
      1,
    ]);
    assertEquals(frames[1], new Uint8Array([42]));
    assertEquals(stream.locked, false);
  });

  it("counts empty source chunks even when they produce no frames", async () => {
    const empty = new Uint8Array();
    let chunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(empty);
        chunks++;
        if (chunks > MAX_WORKER_SSR_OUTPUT_CHUNKS) controller.close();
      },
    });
    await assertRejects(
      () => consumeSSRByteStream(stream, () => fail("Unexpected frame")),
      Error,
      WORKER_SSR_OUTPUT_CHUNK_LIMIT_ERROR.message,
    );
    assertEquals(chunks, MAX_WORKER_SSR_OUTPUT_CHUNKS + 1);
    assertEquals(stream.locked, false);
  });

  it("cancels oversized SSR output before forwarding a frame", async () => {
    let cancellation: unknown;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_WORKER_SSR_OUTPUT_BYTES + 1));
      },
      cancel(reason) {
        cancellation = reason;
      },
    });
    let frames = 0;
    await assertRejects(
      () =>
        consumeSSRByteStream(stream, () => {
          frames++;
        }),
      Error,
      WORKER_SSR_OUTPUT_BYTE_LIMIT_ERROR.message,
    );
    assertEquals(frames, 0);
    assertEquals(cancellation, "Isolated SSR rendering stopped");
    assertEquals(stream.locked, false);
  });
});
