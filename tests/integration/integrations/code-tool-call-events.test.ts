import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { bindCodeToolCallEventWriter } from "#veryfront/runtime/code-tool-call-writer.ts";
import { runWithMandatoryRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import {
  runRemoteIntegrationTool,
  runRemoteIntegrationToolForAgent,
} from "#veryfront/integrations/remote-tools.ts";

/** An explicit credential, so no test reads or changes the process environment. */
const AUTH = { authToken: "unit-integration-token" };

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
    const recorded: Record<string, unknown>[] = [];

    const result = await withMockFetch(
      () => Promise.resolve(Response.json({ content: [], structuredContent: { ts: "1702.5" } })),
      () =>
        withRecordingRun(
          recorded,
          () =>
            runRemoteIntegrationTool("slack__send_message", { channel: "C1", text: "hi" }, AUTH),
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
    const recorded: Record<string, unknown>[] = [];

    const result = await withMockFetch(
      () => Promise.resolve(new Response("channel_not_found", { status: 404 })),
      () =>
        withRecordingRun(
          recorded,
          () => runRemoteIntegrationTool("slack__send_message", { channel: "C404" }, AUTH),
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
    const recorded: Record<string, unknown>[] = [];
    const caller = new AbortController();
    caller.abort(new Error("step cancelled"));

    await withRecordingRun(
      recorded,
      () =>
        assertRejects(() =>
          runRemoteIntegrationTool("slack__send_message", {}, {
            ...AUTH,
            abortSignal: caller.signal,
          })
        ),
    );

    assertEquals(withoutCallId(recorded), [
      { type: "TOOL_CALL_START", toolCallName: "slack__send_message" },
      { type: "TOOL_CALL_END" },
      { type: "TOOL_CALL_RESULT", content: { error: "step cancelled" }, isError: true },
    ]);
  });

  it("leaves an agent's integration call to the agent's own stream", async () => {
    const recorded: Record<string, unknown>[] = [];

    await withMockFetch(
      () => Promise.resolve(Response.json({ content: [], structuredContent: { ok: true } })),
      () =>
        withRecordingRun(
          recorded,
          () => runRemoteIntegrationToolForAgent("github__list_repos", {}, AUTH),
        ),
    );

    assertEquals(recorded, []);
  });

  it("returns the call's result when the run cannot record it", async () => {
    let writes = 0;

    const result = await withMockFetch(
      () => Promise.resolve(Response.json({ content: [], structuredContent: { ok: true } })),
      () =>
        withRecordingRun([], () => runRemoteIntegrationTool("github__list_repos", {}, AUTH), () => {
          writes++;
          return Promise.reject(new Error("event lane closed"));
        }),
    );

    assertEquals(result, { ok: true });
    // The first lost write stops recording for the call.
    assertEquals(writes, 1);
  });

  it("sends the arguments as they were when the call started", async () => {
    const bodies: string[] = [];
    const args = { channel: "A" };

    await withMockFetch(
      (_url, init) => {
        bodies.push(String(init?.body));
        return Promise.resolve(Response.json({ content: [], structuredContent: { ok: true } }));
      },
      () =>
        withRecordingRun([], () => {
          const call = runRemoteIntegrationTool("slack__send_message", args, AUTH);
          args.channel = "B";
          return call;
        }),
    );

    assertEquals(JSON.parse(bodies[0] ?? "{}").arguments, { channel: "A" });
  });

  it("dispatches the request without waiting for the run to record the call", async () => {
    const recorded: Record<string, unknown>[] = [];
    const release = Promise.withResolvers<void>();
    let dispatched = false;

    const call = withMockFetch(
      () => {
        dispatched = true;
        release.resolve();
        return Promise.resolve(Response.json({ content: [], structuredContent: { ok: true } }));
      },
      () =>
        withRecordingRun(
          recorded,
          () => runRemoteIntegrationTool("github__list_repos", {}, AUTH),
          async (events) => {
            // Event persistence is slow: it waits until the request has gone out.
            await release.promise;
            recorded.push(...events);
          },
        ),
    );

    assertEquals(await call, { ok: true });
    assertEquals(dispatched, true);
    // Settling still waited for every write, so the run has the whole call.
    assertEquals(
      recorded.map((event) => event.type),
      ["TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT"],
    );
  });

  it("rethrows an abort reason that cannot be described", async () => {
    const recorded: Record<string, unknown>[] = [];
    const reason = Object.create(null);
    const caller = new AbortController();
    caller.abort(reason);

    let thrown: unknown;
    await withRecordingRun(recorded, async () => {
      try {
        await runRemoteIntegrationTool("slack__send_message", {}, {
          ...AUTH,
          abortSignal: caller.signal,
        });
      } catch (error) {
        thrown = error;
      }
    });

    assertStrictEquals(thrown, reason);
    assertEquals(recorded.at(-1)?.content, { error: "Integration tool call failed" });
    assertEquals(recorded.at(-1)?.isError, true);
  });
});
