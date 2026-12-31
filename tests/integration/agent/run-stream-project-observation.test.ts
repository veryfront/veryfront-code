import "#veryfront/schemas/_test-setup.ts";
import { agent } from "#veryfront/agent";
import {
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  buildAgentRunRuntimeContextPromptBlock,
  captureAgentRunRuntimeContext,
} from "#veryfront/agent/runtime/run-runtime-context.ts";
import {
  getActiveRunEventSink,
  runWithMandatoryRunEventSink,
} from "#veryfront/runtime/run-event-sink-context.ts";
import type { AgentRunEventSink } from "#veryfront/runtime/model-call-context.ts";
import { getRuntimeObservationWriterScope } from "#veryfront/runtime/runtime-observation-carrier.ts";
import {
  bindProjectEventWriter,
  createProjectEventWriter,
} from "../../../src/internal-agents/project-event-writer.ts";
import { createRuntimeAgentStreamResponse } from "../../../src/internal-agents/run-stream.ts";
import { AgentRunSessionManager } from "../../../src/internal-agents/session-manager.ts";

it("binds project runtime prompt context to its writer and revokes it on completion", async () => {
  const canonicalRunId = "55555555-5555-4555-8555-555555555555";
  const projectId = "66666666-6666-4666-8666-666666666666";
  const input = {
    runId: "project-observation-run",
    threadId: crypto.randomUUID(),
    messages: [],
    tools: [],
    context: [],
  };
  const writer = createProjectEventWriter({
    apiUrl: "https://api.veryfront.com",
    token: "test-token",
    ...input,
    canonicalRunId,
    projectId,
    latestEventId: 0,
    latestExternalEventSequence: 0,
  });
  bindProjectEventWriter(input, writer);
  let sink: AgentRunEventSink | undefined;
  let prompt = "";
  const response = await createRuntimeAgentStreamResponse(
    input,
    agent({
      id: "project-observation",
      model: "test/model",
      system: "Reply briefly.",
      skills: false,
      tools: {},
    }),
    {
      sessionManager: new AgentRunSessionManager(),
      createRuntime: () => ({
        stream: () => {
          sink = getActiveRunEventSink();
          prompt = buildAgentRunRuntimeContextPromptBlock(captureAgentRunRuntimeContext());
          return Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.close();
              },
            }),
          );
        },
      }),
    },
  );
  await response.text();
  assertStringIncludes(prompt, `run_id: ${canonicalRunId}`);
  assertEquals(getRuntimeObservationWriterScope(sink), {
    runId: input.runId,
    canonicalRunId,
    projectId,
  });
  assertEquals(captureAgentRunRuntimeContext().runId, undefined);
  assertThrows(() => runWithMandatoryRunEventSink(sink!, () => captureAgentRunRuntimeContext()));
});

it("only trusts a lease-only writer verified for the dispatched project and run", async () => {
  const { runCanonicalWriterProgram } = await import(
    "#veryfront/agent/service/canonical-writer.test-helpers.ts"
  );
  const check = `
    import "#veryfront/schemas/_test-setup.ts";
    import { isOperatorLeaseOnlyWriter } from "./src/agent/service/auth.ts";
    const {token} = JSON.parse(await new Response(Deno.stdin.readable).text());
    Object.prototype.leaseOnly = true;
    const scope = {token, projectId:"00000000-0000-4000-8000-000000000005",runId:"run-1"};
    console.log(JSON.stringify(await Promise.all([
      isOperatorLeaseOnlyWriter(scope),
      isOperatorLeaseOnlyWriter({...scope, runId:"run-2"}),
      isOperatorLeaseOnlyWriter({...scope, token:token+"invalid"}),
      isOperatorLeaseOnlyWriter({...scope, projectId:"other"}),
    ])));
  `;
  assertEquals(
    await runCanonicalWriterProgram(check, {}, { executorLeaseOwner: "worker" }),
    "[true,false,false,false]",
  );
  assertEquals(
    await runCanonicalWriterProgram(check, {}, { workerGeneration: { workerId: "worker" } }),
    "[false,false,false,false]",
  );
});

const scenarios = {
  rejected: "stops before inference when project entry fails",
  accepted: "acknowledges the project entry before inference on the same context as the prompt",
  lease: "preserves ordinary lease-only context without worker observations",
};
for (const [outcome, title] of Object.entries(scenarios)) {
  const rejectEntry = outcome === "rejected", leaseOnly = outcome === "lease";
  it(
    title,
    async () => {
      const { scriptedModel } = await import(
        "#veryfront/agent/runtime/model-runtime.test-helpers.ts"
      );
      const { withMockFetch } = await import("#veryfront/testing/mock-fetch.ts");
      const canonicalRunId = "a5555555-5555-4555-8555-55555555555b";
      const projectId = "66666666-6666-4666-8666-666666666666";
      const input = {
        runId: "project-prompt-run",
        threadId: crypto.randomUUID(),
        messages: [],
        tools: [],
        context: [],
      };
      const model = scriptedModel([{ text: "Verified." }], {
        modelId: "test/project-prompt",
        only: "stream",
      });
      const entries: string[] = [];
      const observations: unknown[] = [];
      let snapshot: ReturnType<typeof captureAgentRunRuntimeContext> | undefined;
      let systemCalls = 0;
      let contexts = 0;
      let eventId = 0;
      await withMockFetch(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const events = body.events as Array<
          {
            type: string;
            modelCallId?: string;
            kind?: string;
            value?: ReturnType<typeof captureAgentRunRuntimeContext>;
          }
        >;
        contexts += events.filter((event) => event.kind === "runtime_context").length;
        for (const entry of body.runtime_observations?.observations ?? []) {
          if (entry.kind !== "execution_entry") continue;
          const source = events[entry.event_index];
          snapshot = source?.value;
          observations.push([
            source?.type,
            source?.kind,
            snapshot?.runId,
            eventId,
            model.callCount,
          ]);
          entries.push(entry.occurrence_id);
          if (rejectEntry) return new Response("entry rejected", { status: 403 });
        }
        eventId += events.length;
        return Response.json({
          run_id: canonicalRunId,
          latest_event_id: eventId,
          latest_external_event_sequence: eventId,
          appended_count: events.length,
          model_call_captures: events.filter((e) => e.type === "MODEL_CALL_CONTEXT").map((e) => ({
            event_id: String(eventId),
            model_call_id: e.modelCallId,
            run_id: canonicalRunId,
            project_id: projectId,
          })),
        });
      }, async () => {
        bindProjectEventWriter(
          input,
          createProjectEventWriter({
            apiUrl: "https://api.veryfront.com",
            token: "test-token",
            leaseOnly,
            ...input,
            canonicalRunId: canonicalRunId.toUpperCase(),
            projectId,
            latestEventId: 0,
            latestExternalEventSequence: 0,
          }),
        );
        const deps: Parameters<typeof createRuntimeAgentStreamResponse>[2] = {
          sessionManager: new AgentRunSessionManager(),
        };
        const start = () =>
          createRuntimeAgentStreamResponse(
            input,
            agent({
              id: "project-prompt",
              model: "test/project-prompt",
              system: () => {
                systemCalls++;
                deps.createRuntime = () => {
                  throw new Error("Runtime replaced after admission");
                };
                return "Reply briefly.";
              },
              skills: false,
              tools: {},
              resolveModelTransport: () => ({ model }),
            }),
            deps,
          );
        if (rejectEntry) {
          await assertRejects(start, Error, "Project event append stopped");
          return;
        }
        const stream = await (await start()).text();
        assertEquals(stream.includes("privateRuntimeObservation"), false);
        assertEquals(stream.includes("occurrence_id"), false);
        if (leaseOnly) return assertEquals(entries.length, 0);
        assertEquals(entries.length, 1);
        assertEquals(stream.includes(entries[0]!), false);
      });
      assertEquals(contexts, 1);
      if (!leaseOnly) {
        assertEquals(observations, [[
          "RUNTIME_EVENT_RECORDED",
          "runtime_context",
          canonicalRunId,
          0,
          0,
        ]]);
        assertMatch(
          entries[0]!,
          /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
        );
      }
      if (rejectEntry) return assertEquals([systemCalls, model.callCount], [0, 0]);
      assertEquals(systemCalls > 0, true);
      assertEquals(model.callCount, 1);
      assertStringIncludes(model.systemPrompts()[0]!, `run_id: ${canonicalRunId}`);
      if (!leaseOnly) {
        assertStringIncludes(
          model.systemPrompts()[0]!,
          buildAgentRunRuntimeContextPromptBlock(snapshot!),
        );
      }
    },
  );
}

it("revokes a retained project observation sink immediately on abort", () => {
  const controller = new AbortController();
  const writer = createProjectEventWriter({
    apiUrl: "https://api.veryfront.com",
    token: "test-token",
    runId: "project-aborted-run",
    threadId: crypto.randomUUID(),
    canonicalRunId: "55555555-5555-4555-8555-555555555555",
    projectId: "66666666-6666-4666-8666-666666666666",
    latestEventId: 0,
    latestExternalEventSequence: 0,
  });
  const sink: AgentRunEventSink = async () => {};
  writer.bindSignal(controller.signal);
  writer.bindObservationSink(sink);
  controller.abort();
  assertThrows(() => runWithMandatoryRunEventSink(sink, () => captureAgentRunRuntimeContext()));
  writer.close();
});
