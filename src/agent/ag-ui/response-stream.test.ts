import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createAgUiResponseStream } from "./response-stream.ts";
import { createAgUiChunkEncoderBridge } from "./chunk-encoder-bridge.ts";
import type { AgUiSseEvent } from "./host-support.ts";

async function collectStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalLength += value.byteLength;
  }

  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(merged);
}

function parseSseFrames(body: string): Array<{ event: string; data: Record<string, unknown> }> {
  return body.split("\n\n").flatMap((frame) => {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    return event && data ? [{ event, data: JSON.parse(data) as Record<string, unknown> }] : [];
  });
}

describe("agent/ag-ui-response-stream", () => {
  it("writes bootstrap events, encoded chunk events, and finalize events", async () => {
    const stream = createAgUiResponseStream({
      agUiInput: {
        runId: "run-1",
        threadId: "thread-1",
        state: { step: "draft" },
        messages: [{ id: "user-1", role: "user" }],
      },
      agentId: "assistant-1",
      execution: {
        agentUIStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "chunk", delta: "hello" };
          },
        },
        fail: async () => {},
        waitForFinish: async () => {},
      },
      encoder: {
        encode: (chunk): AgUiSseEvent[] => [{
          event: "TextMessageContent",
          payload: { delta: String((chunk as { delta: string }).delta) },
        }],
        finalize: () => [{ event: "RunFinished", payload: { metadata: {} } }],
      },
      initialState: { seenDeltas: [] as string[] },
      onChunk: (state, chunk) => {
        state.seenDeltas.push((chunk as { delta: string }).delta);
      },
      getFinalResponse: () => null,
    });

    const frames = parseSseFrames(await collectStreamText(stream));
    assertEquals(
      frames.map((frame) => frame.event),
      ["RunStarted", "StateSnapshot", "MessagesSnapshot", "TextMessageContent", "RunFinished"],
      "bootstrap frames must precede chunk and finalize frames in order",
    );
    assertEquals(frames[0]?.data.runId, "run-1", "RunStarted must carry the request runId");
    assertEquals(
      frames[0]?.data.threadId,
      "thread-1",
      "RunStarted must carry the request threadId",
    );
    assertEquals(
      frames[2]?.data.messages,
      [{ id: "user-1", role: "user" }],
      "MessagesSnapshot must replay the request messages",
    );
  });

  it("fails closed when the trusted error formatter throws", async () => {
    const original = new Error("private execution detail");
    let recorded: unknown;
    const stream = createAgUiResponseStream({
      agUiInput: { runId: "run-1", threadId: "thread-1", state: {}, messages: [] },
      agentId: "assistant-1",
      execution: {
        agentUIStream: {
          [Symbol.asyncIterator]() {
            return { next: () => Promise.reject(original) };
          },
        },
        fail: async (error) => {
          recorded = error;
        },
        waitForFinish: async () => {},
        formatError: () => {
          throw new Error("private formatter detail");
        },
      },
      encoder: { encode: () => [], finalize: () => [] },
      initialState: {},
    });
    const frames = parseSseFrames(await collectStreamText(stream));
    assertEquals(recorded, original);
    const failure = frames.find((frame) => frame.event === "RunError")?.data;
    assertEquals(failure?.code, "STREAM_ERROR");
    assertEquals(failure?.message, "Stream failed");
  });

  it("retains one failed terminal when final cleanup also rejects", async () => {
    const cleanupError = new Error("private cleanup diagnostic");
    let observed: unknown;
    const stream = createAgUiResponseStream({
      agUiInput: { runId: "run-1", threadId: "thread-1", state: {}, messages: [] },
      agentId: "assistant-1",
      execution: {
        agentUIStream: {
          async *[Symbol.asyncIterator]() {
            yield {};
          },
        },
        fail: async (error) => {
          observed = error;
        },
        waitForFinish: () => Promise.reject(cleanupError),
      },
      encoder: {
        encode: (): AgUiSseEvent[] => [{
          event: "RunError",
          payload: { code: "INSUFFICIENT_CREDITS", message: "Insufficient credits" },
        }],
        finalize: () => {
          throw new Error("Failed execution cannot finalize successfully");
        },
      },
      initialState: {},
    });
    const body = await collectStreamText(stream);
    const frames = parseSseFrames(body);
    assertEquals(frames.filter((frame) => frame.event === "RunError").length, 1);
    assertEquals(frames.filter((frame) => frame.event === "RunFinished").length, 0);
    assertEquals(
      frames.find((frame) => frame.event === "RunError")?.data.code,
      "INSUFFICIENT_CREDITS",
    );
    assertEquals(body.includes("private cleanup diagnostic"), false);
    assertEquals(observed, cleanupError);
  });

  it("shares the chunk encoder timing anchor with bootstrap and final events", async () => {
    let now = 100;
    const chunkEncoder = createAgUiChunkEncoderBridge<{ messageId: string }>({
      getRuntimeEvents: (chunk) => [
        { type: "message-start", messageId: chunk.messageId },
        { type: "text-start", id: chunk.messageId },
      ],
      timing: { nowMs: () => now, epochMs: null },
    });

    now = 150;
    const stream = createAgUiResponseStream({
      agUiInput: {
        runId: "run-timing",
        threadId: "thread-timing",
        messages: [],
      },
      agentId: "assistant-1",
      execution: {
        agentUIStream: {
          async *[Symbol.asyncIterator]() {
            now = 175;
            yield { messageId: "msg-1" };
          },
        },
        fail: async () => {},
        waitForFinish: async () => {
          now = 200;
        },
      },
      encoder: chunkEncoder,
      initialState: {},
    });

    const frames = parseSseFrames(await collectStreamText(stream));
    assertEquals(
      frames.filter((frame) =>
        ["RunStarted", "TextMessageStart", "RunFinished"].includes(frame.event)
      ).map((frame) => [frame.event, frame.data.elapsedMs]),
      [
        ["RunStarted", 50],
        ["TextMessageStart", 75],
        ["RunFinished", 100],
      ],
    );
  });

  it("stamps the terminal frame with its emit time (veryfront-issue-inbox#5773)", async () => {
    // The host writes every frame through this stream, including the RunError
    // it composes itself when the execution throws. Both terminals must carry
    // AG-UI's `timestamp`: the platform reads it as when the runtime finished
    // the run, and otherwise charges the stream backlog before its executor
    // read the frame to the runtime.
    const terminalStamp = async (
      fails: boolean,
    ): Promise<{ event: string; timestamp: unknown }> => {
      const stream = createAgUiResponseStream({
        agUiInput: { runId: "run-5773", threadId: "thread-5773", messages: [] },
        agentId: "assistant-1",
        execution: {
          agentUIStream: {
            // Written as an explicit iterator rather than a generator because
            // neither case yields a chunk: the failing one rejects, and the
            // succeeding one ends the stream straight away so that its terminal
            // frame comes from the encoder's `finalize`.
            [Symbol.asyncIterator]() {
              return {
                next: () =>
                  fails
                    ? Promise.reject(new Error("upstream died"))
                    : Promise.resolve({ value: undefined, done: true as const }),
              };
            },
          },
          fail: async () => {},
          waitForFinish: async () => {},
        },
        encoder: {
          encode: (): AgUiSseEvent[] => [],
          finalize: (): AgUiSseEvent[] => [{ event: "RunFinished", payload: { metadata: {} } }],
        },
        initialState: {},
      });
      const frames = parseSseFrames(await collectStreamText(stream));
      const terminal = frames.find((frame) =>
        frame.event === "RunFinished" || frame.event === "RunError"
      );
      assertExists(terminal);
      return { event: terminal.event, timestamp: terminal.data.timestamp };
    };

    const before = Date.now();
    const finished = await terminalStamp(false);
    const errored = await terminalStamp(true);
    const after = Date.now();

    assertEquals([finished.event, errored.event], ["RunFinished", "RunError"]);
    for (const { event, timestamp } of [finished, errored]) {
      assertEquals(
        typeof timestamp === "number" && timestamp >= before && timestamp <= after,
        true,
        `${event} must carry an emit-time timestamp, got ${
          String(timestamp)
        } outside [${before}, ${after}]`,
      );
    }
  });

  it("emits RunError and swallows execution.fail rejections", async () => {
    let failedWith: unknown;
    const stream = createAgUiResponseStream({
      agUiInput: {
        runId: "run-2",
        threadId: "thread-2",
        messages: [],
      },
      agentId: "assistant-1",
      execution: {
        agentUIStream: {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                throw new Error("stream exploded");
              },
            };
          },
        },
        fail: async (error) => {
          failedWith = error;
          throw new Error("fail exploded");
        },
        waitForFinish: async () => {},
      },
      encoder: {
        encode: () => [],
        finalize: () => [],
      },
      initialState: {},
    });

    const text = await collectStreamText(stream);
    assertStringIncludes(text, "event: RunError");
    assertStringIncludes(text, "stream exploded");
    assertEquals(
      failedWith instanceof Error && failedWith.message === "stream exploded",
      true,
      "execution.fail must be notified with the stream error",
    );
    const runError = parseSseFrames(text).find((frame) => frame.event === "RunError");
    assertEquals(runError?.data.code, "STREAM_ERROR", "RunError must carry the STREAM_ERROR code");
    assertEquals(
      runError?.data.message,
      "stream exploded",
      "RunError must carry the stream error message",
    );
  });

  it("passes accumulated state into getFinalResponse", async () => {
    let finalSeen: string[] | undefined;

    const stream = createAgUiResponseStream({
      agUiInput: {
        runId: "run-3",
        threadId: "thread-3",
        messages: [],
      },
      agentId: "assistant-1",
      execution: {
        agentUIStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "chunk", delta: "a" };
            yield { type: "chunk", delta: "b" };
          },
        },
        fail: async () => {},
        waitForFinish: async () => {},
      },
      encoder: {
        encode: () => [],
        finalize: () => [],
      },
      initialState: { seen: [] as string[] },
      onChunk: (state, chunk) => {
        state.seen.push((chunk as { delta: string }).delta);
      },
      getFinalResponse: (state) => {
        finalSeen = [...state.seen];
        return null;
      },
    });

    await collectStreamText(stream);
    assertEquals(finalSeen, ["a", "b"]);
  });

  it("normalizes missing state to an empty snapshot object", async () => {
    const stream = createAgUiResponseStream({
      agUiInput: {
        runId: "run-4",
        threadId: "thread-4",
        messages: [],
      },
      agentId: "assistant-1",
      execution: {
        agentUIStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "chunk", delta: "noop" };
          },
        },
        fail: async () => {},
        waitForFinish: async () => {},
      },
      encoder: {
        encode: () => [],
        finalize: () => [],
      },
      initialState: {},
    });

    const text = await collectStreamText(stream);
    const stateSnapshot = parseSseFrames(text).find((frame) => frame.event === "StateSnapshot")
      ?.data;
    assertEquals(stateSnapshot?.snapshot, {});
    assertEquals(
      typeof stateSnapshot?.elapsedMs === "number" &&
        Number.isFinite(stateSnapshot.elapsedMs) && stateSnapshot.elapsedMs >= 0,
      true,
    );
    assertEquals(
      typeof stateSnapshot?.emittedAt === "number" &&
        Number.isInteger(stateSnapshot.emittedAt) && stateSnapshot.emittedAt > 0,
      true,
    );
  });

  it("stops consuming chunks after the response stream is cancelled", async () => {
    let releaseSecondChunk: (() => void) | undefined;
    const secondChunkReady = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });
    let seenChunks = 0;
    let waitForFinishCalls = 0;

    const stream = createAgUiResponseStream({
      agUiInput: {
        runId: "run-5",
        threadId: "thread-5",
        messages: [],
      },
      agentId: "assistant-1",
      execution: {
        agentUIStream: {
          async *[Symbol.asyncIterator]() {
            yield { type: "chunk", delta: "a" };
            await secondChunkReady;
            yield { type: "chunk", delta: "b" };
          },
        },
        fail: async () => {},
        waitForFinish: async () => {
          waitForFinishCalls += 1;
        },
      },
      encoder: {
        encode: (chunk): AgUiSseEvent[] => [{
          event: "TextMessageContent",
          payload: { delta: String((chunk as { delta: string }).delta) },
        }],
        finalize: () => [{ event: "RunFinished", payload: { metadata: {} } }],
      },
      initialState: {},
      onChunk: () => {
        seenChunks += 1;
      },
    });

    const reader = stream.getReader();
    for (let index = 0; index < 4; index += 1) {
      const { done } = await reader.read();
      assertEquals(done, false);
    }
    await reader.cancel();
    releaseSecondChunk?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assertEquals(seenChunks, 1);
    assertEquals(waitForFinishCalls, 0);
  });
});
