import "#veryfront/schemas/_test-setup.ts";
import { deleteEnv, getEnv, setEnv } from "#veryfront/compat/process.ts";
import { refreshEnvironmentConfig } from "#veryfront/config/environment-config.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { bindCodeToolCallEventWriter } from "#veryfront/runtime/code-tool-call-writer.ts";
import { runWithMandatoryRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import { runRemoteIntegrationTool, runRemoteIntegrationToolForAgent } from "./remote-tools.ts";

const ENV_KEYS = [
  "PROXY_MODE",
  "VERYFRONT_API_BASE_URL",
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_PROJECT_SLUG",
] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, getEnv(key)]));

function configureRemoteTools(): void {
  for (const key of ENV_KEYS) deleteEnv(key);
  setEnv("VERYFRONT_API_BASE_URL", "https://api.test");
  setEnv("VERYFRONT_API_TOKEN", "environment-token");
  refreshEnvironmentConfig();
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) deleteEnv(key);
    else setEnv(key, value);
  }
  refreshEnvironmentConfig();
});

/** A run whose code's tool calls are recorded into `recorded`. */
function withRecordingRun<T>(
  recorded: Record<string, unknown>[],
  operation: () => Promise<T>,
  write?: (events: Record<string, unknown>[]) => Promise<void>,
): Promise<T> {
  const sink = () => {};
  bindCodeToolCallEventWriter(
    sink,
    write ?? ((events) => {
      recorded.push(...events);
      return Promise.resolve();
    }),
  );
  return runWithMandatoryRunEventSink(sink, operation);
}

function withoutCallId(events: Record<string, unknown>[]): Record<string, unknown>[] {
  return events.map(({ toolCallId: _id, ...rest }) => rest);
}

describe("integrations/code tool call events", () => {
  it("records a code integration call on the run with its arguments and result", async () => {
    configureRemoteTools();
    const recorded: Record<string, unknown>[] = [];

    const result = await withMockFetch(
      () => Promise.resolve(Response.json({ content: [], structuredContent: { ts: "1702.5" } })),
      () =>
        withRecordingRun(
          recorded,
          () => runRemoteIntegrationTool("slack__send_message", { channel: "C1", text: "hi" }),
        ),
    );

    assertEquals(result, { ts: "1702.5" });
    assertEquals(withoutCallId(recorded), [
      { type: "TOOL_CALL_START", toolCallName: "slack__send_message" },
      { type: "TOOL_CALL_ARGS", delta: '{"channel":"C1","text":"hi"}' },
      { type: "TOOL_CALL_END" },
      { type: "TOOL_CALL_RESULT", content: { ts: "1702.5" }, isError: false },
    ]);
    const ids = new Set(recorded.map((event) => event.toolCallId));
    assertEquals(ids.size, 1);
    assertEquals(typeof [...ids][0], "string");
  });

  it("records a refused call as an error result", async () => {
    configureRemoteTools();
    const recorded: Record<string, unknown>[] = [];

    const result = await withMockFetch(
      () => Promise.resolve(new Response("channel_not_found", { status: 404 })),
      () =>
        withRecordingRun(
          recorded,
          () => runRemoteIntegrationTool("slack__send_message", { channel: "C404" }),
        ),
    );

    assertEquals(
      withoutCallId(recorded).map((event) => event.type),
      ["TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT"],
    );
    assertEquals(recorded[3]?.content, result);
    assertEquals(recorded[3]?.isError, true);
  });

  it("records a call that throws as an error result and still throws", async () => {
    configureRemoteTools();
    const recorded: Record<string, unknown>[] = [];
    const caller = new AbortController();
    caller.abort(new Error("step cancelled"));

    await withRecordingRun(
      recorded,
      () =>
        assertRejects(() =>
          runRemoteIntegrationTool("slack__send_message", {}, { abortSignal: caller.signal })
        ),
    );

    assertEquals(withoutCallId(recorded), [
      { type: "TOOL_CALL_START", toolCallName: "slack__send_message" },
      { type: "TOOL_CALL_END" },
      { type: "TOOL_CALL_RESULT", content: { error: "step cancelled" }, isError: true },
    ]);
  });

  it("leaves an agent's integration call to the agent's own stream", async () => {
    configureRemoteTools();
    const recorded: Record<string, unknown>[] = [];

    await withMockFetch(
      () => Promise.resolve(Response.json({ content: [], structuredContent: { ok: true } })),
      () =>
        withRecordingRun(
          recorded,
          () => runRemoteIntegrationToolForAgent("github__list_repos", {}),
        ),
    );

    assertEquals(recorded, []);
  });

  it("returns the call's result when the run cannot record it", async () => {
    configureRemoteTools();
    let writes = 0;

    const result = await withMockFetch(
      () => Promise.resolve(Response.json({ content: [], structuredContent: { ok: true } })),
      () =>
        withRecordingRun([], () => runRemoteIntegrationTool("github__list_repos", {}), () => {
          writes++;
          return Promise.reject(new Error("event lane closed"));
        }),
    );

    assertEquals(result, { ok: true });
    // The first lost write stops recording for the call.
    assertEquals(writes, 1);
  });
});
