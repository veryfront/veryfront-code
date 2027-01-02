import "#veryfront/schemas/_test-setup.ts";
import fc from "npm:fast-check@4.11.1";
import { agent } from "#veryfront/agent";
import { parseAgUiSseResponse } from "#veryfront/agent/ag-ui/sse-parser.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { byteStream, dataLines, sseCases } from "#veryfront/testing/sse.test-helpers.ts";
import { createRuntimeAgentStreamResponse } from "./run-stream.ts";
import { AgentRunSessionManager } from "./session-manager.ts";

describe("internal runtime SSE relay", () => {
  it("maps each runtime delta through the AG-UI writer including the EOF remainder", async () => {
    const source = agent({
      id: "test-stream",
      model: "anthropic/test",
      system: "Test.",
      skills: false,
      tools: {},
    });
    await fc.assert(
      fc.asyncProperty(sseCases, async ({ values, multiline, terminated, cuts }) => {
        const frames = values.map((delta) =>
          dataLines({ type: "text-delta", delta }, multiline, "\n")
        );
        const wire = [": ping", "", "data: {", ...frames].join("\n\n") + (terminated ? "\n\n" : "");
        const response = await createRuntimeAgentStreamResponse(
          {
            threadId: crypto.randomUUID(),
            runId: "run_stream",
            messages: [],
            tools: [],
            context: [],
          },
          source,
          {
            sessionManager: new AgentRunSessionManager(),
            createRuntime: () => ({ stream: () => Promise.resolve(byteStream(wire, cuts)) }),
          },
        );
        const run = await parseAgUiSseResponse(response);
        assertEquals(
          run.events.filter((e) => e.type === "TEXT_MESSAGE_CONTENT").map((e) => e.delta),
          values,
        );
      }),
      { numRuns: 16 },
    );
  });
});
