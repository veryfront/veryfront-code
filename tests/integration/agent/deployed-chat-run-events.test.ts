import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { createAgUiHandler } from "#veryfront/agent/ag-ui/handler.ts";
import { runWithApplicationInferenceAdmission } from "#veryfront/agent/runtime/application-inference-admission.ts";
import { createEphemeralAgent } from "#veryfront/agent/factory.ts";
import { tool } from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { ModelRuntime, ModelRuntimeCallOptions } from "#veryfront/provider/types.ts";

const RUN_ID = "550e8400-e29b-41d4-a716-446655440077";

/** First step calls `lookup`; the second answers. */
function createLookupModel(): ModelRuntime<ModelRuntimeCallOptions> {
  let calls = 0;
  return {
    provider: "test",
    modelId: "test/deployed-chat-run-events",
    doGenerate: () => {
      throw new Error("Expected the streaming path");
    },
    doStream: () => {
      calls += 1;
      const step = calls;
      return Promise.resolve({
        stream: new ReadableStream<unknown>({
          start(controller) {
            if (step === 1) {
              controller.enqueue({
                type: "tool-call",
                toolCallId: "lookup-call-1",
                toolName: "lookup",
                input: '{"query":"pulpit"}',
              });
              controller.enqueue({ type: "finish", finishReason: "tool-calls" });
            } else {
              controller.enqueue({
                type: "text-delta",
                id: "text-1",
                delta: "He climbs a ladder.",
              });
              controller.enqueue({ type: "finish", finishReason: "stop" });
            }
            controller.close();
          },
        }),
      });
    },
  };
}

interface Recorded {
  appended: Record<string, unknown>[];
  authorizations: string[];
  /** What happened, in order: each append and the run's finalization. */
  order: string[];
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function runDeployedChatTurn(
  runEventToken: string | undefined,
  appendStatus = 200,
): Promise<Recorded & { body: string }> {
  const recorded: Recorded = { appended: [], authorizations: [], order: [] };
  // The run is finalized after the page's stream closes, once its events reached it.
  const finalized = deferred();
  let body = "";
  const agent = createEphemeralAgent({
    id: "deployed-chat-run-events",
    model: "admitted-alias",
    system: "Look things up.",
    tools: {
      lookup: tool({
        id: "lookup",
        description: "Looks a passage up.",
        inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
        execute: () => Promise.resolve({ page: 52 }),
      }),
    },
    skills: [],
    resolveModelTransport: () => Promise.resolve({ model: createLookupModel() }),
  });

  await withMockFetch(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith(`/runs/${RUN_ID}/events`) && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { events: Record<string, unknown>[] };
      recorded.appended.push(...body.events);
      recorded.authorizations.push(new Headers(init.headers).get("authorization") ?? "");
      recorded.order.push("append");
      if (appendStatus !== 200) {
        return Response.json({ detail: "refused" }, { status: appendStatus });
      }
      const sequence = recorded.appended.length;
      return Response.json({
        run_id: RUN_ID,
        latest_event_id: sequence,
        latest_external_event_sequence: sequence,
        appended_count: body.events.length,
        acknowledged_event_ids: body.events.map((_, index) =>
          sequence - body.events.length + index + 1
        ),
      });
    }
    return new Response("not found", { status: 404 });
  }, async () => {
    const response = await runWithApplicationInferenceAdmission(
      () =>
        Promise.resolve({
          runId: RUN_ID,
          inferenceToken: "vf_inference_deployed_chat",
          ...(runEventToken ? { runEventToken } : {}),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          finalize: (status) => {
            recorded.order.push(`finalize:${status}`);
            finalized.resolve();
          },
        }),
      () =>
        createAgUiHandler({ agent })(
          new Request("http://localhost/api/ag-ui", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              threadId: crypto.randomUUID(),
              messages: [{ id: "msg-1", role: "user", parts: [{ type: "text", text: "How?" }] }],
            }),
          }),
        ),
    );
    assertEquals(response.status, 200);
    body = await response.text();
    await finalized.promise;
  });
  return { ...recorded, body };
}

describe("deployed chat page run events", () => {
  it("records the run's tool calls on the run before finishing it", async () => {
    const recorded = await runDeployedChatTurn("vf_run_event_deployed_chat");

    const toolEvents = recorded.appended
      .filter((event) => String(event.type).startsWith("TOOL_CALL_"))
      .map((event) => ({ type: event.type, toolCallId: event.toolCallId }));
    assertEquals(toolEvents, [
      { type: "TOOL_CALL_START", toolCallId: "lookup-call-1" },
      { type: "TOOL_CALL_ARGS", toolCallId: "lookup-call-1" },
      { type: "TOOL_CALL_END", toolCallId: "lookup-call-1" },
      { type: "TOOL_CALL_RESULT", toolCallId: "lookup-call-1" },
    ]);
    assertEquals(
      recorded.appended.find((event) => event.type === "TOOL_CALL_START")?.toolCallName,
      "lookup",
    );
    // The API refuses a tool result without `isError`.
    assertEquals(
      recorded.appended.find((event) => event.type === "TOOL_CALL_RESULT")?.isError,
      false,
    );
    assertEquals(
      recorded.authorizations.every((value) => value === "Bearer vf_run_event_deployed_chat"),
      true,
    );
    assertEquals(recorded.order.at(-1), "finalize:completed");
    assertEquals(recorded.order.filter((entry) => entry.startsWith("finalize")).length, 1);
  });

  it("finishes the run unrecorded when the admission carried no event token", async () => {
    const recorded = await runDeployedChatTurn(undefined);

    assertEquals(recorded.appended, []);
    assertEquals(recorded.order, ["finalize:completed"]);
  });

  it("still finishes the run when the API refuses its events", async () => {
    const recorded = await runDeployedChatTurn("vf_run_event_refused", 403);

    assertEquals(recorded.order.filter((entry) => entry === "append").length, 1);
    assertEquals(recorded.order.at(-1), "finalize:completed");
    assertEquals(recorded.body.includes("event: RunFinished"), true);
    assertEquals(recorded.body.includes("He climbs a ladder."), true);
  });
});
