import "#veryfront/schemas/_test-setup.ts";
import fc from "npm:fast-check@4.11.1";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { byteStream, dataLines, sseCases } from "#veryfront/testing/sse.test-helpers.ts";
import {
  observeRuntimeStream,
  withLocalChildExecution,
} from "../composition/local-child-execution.ts";
import { isTextSseChunk, textDeltaFromSseChunk } from "../runtime/stream-replay-recovery.ts";
import { closeSSEStream, sendSSE } from "../runtime/sse-utils.ts";
import { streamDataStreamEvents } from "./data-stream.ts";
import { readExecutorDataEvents } from "./executor-data-stream.ts";
import { ExecutorAgentError } from "../hosted/executor-agent-schema.ts";

function executor(body: ReadableStream<Uint8Array>) {
  return Array.fromAsync(readExecutorDataEvents(body, new AbortController().signal));
}

describe("runtime data streams", () => {
  it("round trips the runtime writer through the LF data reader", async () => {
    await fc.assert(
      fc.asyncProperty(sseCases, async ({ values, cuts }) => {
        const expected = values.map((delta) => ({ type: "text-delta", delta }));
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder();
            for (const event of expected) sendSSE(controller, encoder, event);
            closeSSEStream(controller);
          },
        });
        const chunks = await Array.fromAsync(body);
        assertEquals(chunks.map(isTextSseChunk), values.map(() => true));
        assertEquals(chunks.map(textDeltaFromSseChunk), values);
        const wire = chunks.map((chunk) => new TextDecoder().decode(chunk)).join("");
        assertEquals(wire, expected.map((e) => dataLines(e, false, "\n") + "\n\n").join(""));
        assertEquals<unknown>(
          await Array.fromAsync(streamDataStreamEvents(byteStream(wire, cuts))),
          expected,
        );
      }),
      { numRuns: 30 },
    );
  });

  it("delivers the same generated events to the runtime and local child observer through EOF", async () => {
    await fc.assert(
      fc.asyncProperty(sseCases, async ({ values, multiline, terminated, cuts }) => {
        const expected = values.map((delta) => ({ type: "text-delta", delta }));
        const frames = expected.map((e) => dataLines(e, multiline, "\n"));
        const wire = [": ping", "", "data: {", ...frames].join("\n\n") + (terminated ? "\n\n" : "");
        assertEquals<unknown>(
          await Array.fromAsync(streamDataStreamEvents(byteStream(wire, cuts))),
          expected,
        );
        const observed: unknown[] = [];
        const forwarded = await withLocalChildExecution(
          () => Promise.reject(new Error("unexpected delegation")),
          () => new Response(observeRuntimeStream(byteStream(wire, cuts))).text(),
          (event) => {
            observed.push(event);
            return Promise.resolve();
          },
        );
        assertEquals(forwarded, wire);
        assertEquals(observed, expected);
      }),
      { numRuns: 40 },
    );
  });

  it("requires complete LF data frames and a terminal executor event", async () => {
    await fc.assert(
      fc.asyncProperty(sseCases, async ({ values, multiline, cuts }) => {
        const expected = [...values.map((delta) => ({ type: "text-delta", delta })), {
          type: "message-finish",
        }];
        const text = expected.map((e) => dataLines(e, multiline, "\n")).join("\n\n");
        assertEquals<unknown>(await executor(byteStream(text + "\n\n", cuts)), expected);
        await assertRejects(() => executor(byteStream(text, cuts)), ExecutorAgentError);
      }),
      { numRuns: 40 },
    );
  });

  it("rejects foreign executor framing and malformed payloads", async () => {
    const end = 'data: {"type":"message-finish"}\n\n';
    for (
      const wire of [
        ": ping\n\n" + end,
        "\n\n" + end,
        "data: {\n\n" + end,
        end.replaceAll("\n", "\r\n"),
      ]
    ) {
      await assertRejects(() => executor(byteStream(wire, [1, 5])), ExecutorAgentError);
    }
  });
});
