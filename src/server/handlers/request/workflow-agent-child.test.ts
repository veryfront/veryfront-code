import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { getActiveRunEventSink } from "#veryfront/runtime/run-event-sink-context.ts";
import { getRuntimeObservationWriterBinding } from "#veryfront/runtime/runtime-observation-carrier.ts";
import {
  acceptInheritedRunAdmission,
  acceptWorkflowInheritedRunAdmission,
} from "#veryfront/agent/hosted/terminal-credential.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit } from "#veryfront/testing/mock-fetch.ts";
import { __resetVeryfrontCloudCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.ts";
import { seedServedCatalogForTests } from "#veryfront/provider/veryfront-cloud/catalog-client.test-helpers.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { tool } from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import { StepExecutor } from "#veryfront/workflow/executor/step-executor.ts";
import { DAGExecutor } from "#veryfront/workflow/executor/dag/index.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import type { WorkflowNode, WorkflowRun } from "#veryfront/workflow/types.ts";
import { step } from "#veryfront/workflow/dsl/step.ts";
import {
  executeLocalChild,
  observeGeneratedAgentTurn,
} from "#veryfront/agent/composition/local-child-execution.ts";
import { createWorkflowAgentNodeRunner } from "./workflow-agent-child.ts";
import { getActiveHostedRunEventWriterCapability } from "#veryfront/agent/hosted/child-run-event-writer-token.ts";

const parentId = "11111111-1111-4111-8111-111111111111";
const childId = "22222222-2222-4222-8222-222222222222";
const conversationId = "33333333-3333-4333-8333-333333333333";
const encode = (value: unknown) => `test.${btoa(JSON.stringify(value))}.signature`;
const eventToken = encode({
  tokenUse: "run_event_writer",
  runId: "run_parent",
  projectId: "11111111-1111-4111-8111-111111111111",
  projectExecutionAttempt: { canonicalRunId: parentId, workerId: "worker", attemptId: "attempt" },
});
const terminalToken = encode({
  tokenUse: "run_event_writer",
  writerPurpose: "current_run_terminal",
  runId: "run_child",
  projectId: "11111111-1111-4111-8111-111111111111",
  canonicalRunId: childId,
  dispatchNonce: "nonce",
});
const json = (value: unknown, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
function requestHeaders(init: Parameters<typeof globalThis.fetch>[1]) {
  return new Headers(observeFetchRequestInit(init).headers);
}
function requestJsonBody(init: Parameters<typeof globalThis.fetch>[1]) {
  const body = observeFetchRequestInit(init).body;
  return body ? JSON.parse(String(body)) : {};
}
function admission(
  status = "running",
  output: unknown = null,
  id = childId,
  publicId = "run_child",
  parent = parentId,
  outputFormat?: "text-data-v1",
) {
  const responseBody = outputFormat
    ? {
      version: 1,
      canonicalRunId: id,
      parentRunId: parent,
      projectId: "11111111-1111-4111-8111-111111111111",
      agentId: "coordinator",
      dispatchNonce: id === childId ? "nonce" : "nonce-child",
      conversationId,
      outputMessageId: "44444444-4444-4444-8444-444444444444",
      status,
      output,
      outputFormat,
    }
    : {
      id,
      status,
      output,
      project_id: "11111111-1111-4111-8111-111111111111",
      parent_run_id: parent,
      target: { type: "agent", id: "coordinator" },
      conversation_id: conversationId,
      output_message_id: "44444444-4444-4444-8444-444444444444",
    };
  return json(
    responseBody,
    202,
    {
      "Cache-Control": "no-store",
      ...(outputFormat ? { "Content-Type": "application/vnd.veryfront.inherited-run+json" } : {}),
      "X-Veryfront-Run-Terminal-Token": id === childId ? terminalToken : encode({
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        runId: publicId,
        projectId: "11111111-1111-4111-8111-111111111111",
        canonicalRunId: id,
        dispatchNonce: "nonce-child",
      }),
      "X-Veryfront-Run-Invocation-Token": "child-invocation",
      "X-Veryfront-Inference-Token": "child-inference",
      "X-Veryfront-Run-Event-Token": "child-event",
      "X-Veryfront-Run-Renewal-Token": "child-renewal",
      "X-Veryfront-Run-Lease-Expires-At": new Date(Date.now() + 60000).toISOString(),
      "X-Veryfront-Run-Event-Sequence": "0",
      "X-Veryfront-Run-External-Event-Sequence": "0",
    },
  );
}
function entryReceipt() {
  return Promise.resolve(json({
    run_id: childId,
    latest_event_id: 2,
    latest_external_event_sequence: 1,
    appended_count: 1,
  }));
}
function runner(send: typeof fetch, token = eventToken) {
  return createWorkflowAgentNodeRunner({
    runId: "run_parent",
    projectId: "11111111-1111-4111-8111-111111111111",
    apiUrl: "https://api.example.test",
    eventToken: token,
    authToken: "parent-invocation",
    fetch: send,
  });
}
const invocation = {
  nodeId: "research",
  runId: "run_parent",
  agentId: "coordinator",
  input: { query: "brief" },
};

describe("workflow agent child protocol", () => {
  beforeEach(() => {
    __resetVeryfrontCloudCatalogForTests();
    seedServedCatalogForTests();
  });
  afterEach(() => {
    __resetVeryfrontCloudCatalogForTests();
  });
  it("sends both parent lifecycle events through the host even when child admission fails", async () => {
    const calls: unknown[] = [];
    const run = createWorkflowAgentNodeRunner({
      runId: "run_parent",
      projectId: parentId,
      apiUrl: "https://api.example.test",
      eventToken,
      authToken: "parent-invocation",
      hostAppend: async (endpoint, body, signal, digest, kind) => {
        const [step] = JSON.parse(body).events;
        calls.push([endpoint, step.type, step.stepId, step.status, digest, kind, signal.aborted]);
        return { status: 204, body: null };
      },
      fetch: (url) => {
        calls.push(String(url));
        throw new Error("Admission failed");
      },
    });
    await assertRejects(() =>
      run({ ...invocation, execute: async () => ({ success: true, executionTime: 0 }) })
    );
    const digest = await computeHash(parentId + ":attempt:research");
    assertEquals(calls, [
      ["events", "STEP_STARTED", "research", undefined, digest, "workflow-node-start", false],
      "https://api.example.test/runs",
      ["events", "STEP_FINISHED", "research", "failed", digest, "workflow-node-finish", false],
    ]);
  });
  it("binds node start replay to the attempt while retaining one child invocation key", async () => {
    const starts: string[] = [];
    const finishes: string[] = [];
    const children: string[] = [];
    const encodedClaims = eventToken.split(".")[1];
    assertExists(encodedClaims);
    const claims = JSON.parse(atob(encodedClaims));
    for (const [attemptId, issuedAt] of [["attempt", 1], ["attempt", 2], ["next-attempt", 3]]) {
      const token = encode({
        ...claims,
        iat: issuedAt,
        projectExecutionAttempt: { ...claims.projectExecutionAttempt, attemptId },
      });
      const send: typeof fetch = (url, init) => {
        const key = requestHeaders(init).get("Idempotency-Key")!;
        if (String(url).endsWith("/events")) {
          (key.startsWith("workflow-node-start:") ? starts : finishes).push(key);
          return Promise.resolve(json({}));
        }
        children.push(key);
        return Promise.resolve(admission("completed", { result: 42 }));
      };
      assertEquals(
        await runner(send, token)({
          ...invocation,
          execute: () => {
            throw new Error("Completed child must not execute again");
          },
        }),
        {
          success: true,
          output: { result: 42 },
          executionTime: 0,
        },
      );
    }
    assertEquals(starts[0], starts[1]);
    assertEquals(starts[0] === starts[2], false);
    // The finish replays on the same terms as its start: one key per attempt.
    assertEquals(finishes.map((key) => key.replace("workflow-node-finish:", "")), [
      starts[0]!.replace("workflow-node-start:", ""),
      starts[1]!.replace("workflow-node-start:", ""),
      starts[2]!.replace("workflow-node-start:", ""),
    ]);
    assertEquals(children, [children[0], children[0], children[0]]);
  });

  for (const structured of [false, true]) {
    it(`stores only ${structured ? "structured" : "text-only"} workflow agent results`, async () => {
      const output = {
        text: "brief",
        toolCalls: [],
        status: "completed",
        usage: { totalTokens: 1 },
        ...(structured ? { object: { category: "billing" } } : {}),
      };
      let finalized: unknown;
      const persistedText: string[] = [];
      let cursor = 0;
      const send: typeof fetch = (url, init) => {
        if (String(url).endsWith("/runs")) return Promise.resolve(admission());
        if (String(url).endsWith(`/runs/${childId}/events`)) {
          const events = requestJsonBody(init).events;
          for (const event of events) {
            if (event.type === "TEXT_MESSAGE_CONTENT") persistedText.push(event.delta);
          }
          cursor += events.length;
          return Promise.resolve(json({
            run_id: childId,
            latest_event_id: cursor,
            latest_external_event_sequence: cursor,
            appended_count: events.length,
          }));
        }
        if (String(url).endsWith("/finalize")) {
          finalized = requestJsonBody(init);
          return Promise.resolve(json({ id: childId, status: "completed" }));
        }
        return Promise.resolve(json({}));
      };
      const result = await runner(send)({
        ...invocation,
        execute: () => Promise.resolve({ success: true, output, executionTime: 1 }),
      });
      assertEquals(result.output, output);
      assertEquals(persistedText, ["brief"]);
      assertEquals(finalized, {
        status: "completed",
        final_text: "brief",
        ...(structured ? { output: { category: "billing" } } : {}),
      });
    });
  }

  for (const filteredText of ["Contact [REDACTED]", ""]) {
    it(`replays authoritative post-middleware text ${JSON.stringify(filteredText)}`, async () => {
      let stored: unknown;
      let cursor = 0;
      let finalized = false;
      const deltas: string[] = [];
      const send: typeof fetch = (url, init) => {
        const path = new URL(String(url)).pathname;
        const body = requestJsonBody(init);
        if (path === `/runs/${parentId}/events`) return Promise.resolve(json({}));
        if (path === "/runs") {
          return Promise.resolve(
            finalized
              ? admission("completed", stored, childId, "run_child", parentId, "text-data-v1")
              : admission(),
          );
        }
        if (path.endsWith("/events")) {
          for (const event of body.events) {
            if (event.type === "TEXT_MESSAGE_CONTENT") deltas.push(event.delta);
          }
          cursor += body.events.length;
          return Promise.resolve(
            json({
              run_id: childId,
              latest_event_id: cursor,
              latest_external_event_sequence: cursor,
              appended_count: body.events.length,
            }),
          );
        }
        assertEquals(body.final_text, filteredText);
        assertEquals(body.output, undefined);
        stored = { text: body.final_text };
        finalized = true;
        return Promise.resolve(json({ id: childId, status: "completed" }));
      };
      const fresh = await runner(send)({
        ...invocation,
        execute: async () => {
          await observeGeneratedAgentTurn("provider-message", {
            text: "Contact synthetic-person@example.test",
            toolCalls: [],
          });
          return {
            success: true,
            output: { text: filteredText, toolCalls: 0, status: "completed" },
            executionTime: 1,
          };
        },
      });
      assertEquals(fresh.success, true);
      assertEquals(fresh.output, { text: filteredText, toolCalls: 0, status: "completed" });
      const replay = await runner(send)({
        ...invocation,
        execute: () => {
          throw new Error("Replay must not execute");
        },
      });
      assertEquals(replay.output, { text: filteredText, status: "completed" });
      assertEquals(deltas, ["Contact synthetic-person@example.test"]);
    });
  }

  it("acknowledges node start then admits, executes locally once and finalizes with exact child authority", async () => {
    const order: string[] = [];
    const send: typeof fetch = (_url, init) => {
      const url = String(_url);
      const headers = requestHeaders(init);
      const body = requestJsonBody(init);
      if (url.endsWith(`/runs/${parentId}/events`)) {
        assertEquals(headers.get("Authorization"), `Bearer ${eventToken}`);
        if (body.events[0].type === "STEP_STARTED") {
          order.push("start");
          assertEquals(body.events, [{
            type: "STEP_STARTED",
            stepId: "research",
            stepName: "research",
          }]);
        } else {
          order.push("finish");
          assertEquals(body.events, [{
            type: "STEP_FINISHED",
            stepId: "research",
            stepName: "research",
            status: "completed",
          }]);
        }
        return Promise.resolve(json({}));
      }
      if (url.endsWith("/runs")) {
        order.push("admit");
        assertEquals(headers.get("Accept"), "application/vnd.veryfront.inherited-run+json");
        assertEquals(headers.get("X-Veryfront-Run-Event-Token"), eventToken);
        assertEquals(headers.get("Authorization"), "Bearer parent-invocation");
        assertEquals(body.parent_run_id, parentId);
        assertEquals(body.node_id, "research");
        assertEquals(body.input, { text: JSON.stringify(invocation.input) });
        return Promise.resolve(admission());
      }
      if (url.endsWith(`/runs/${childId}/events`)) {
        order.push("entry");
        assertEquals(headers.get("Authorization"), "Bearer child-event");
        assertEquals(body.events.length, 1);
        const [event] = body.events;
        assertEquals(event.type, "RUNTIME_EVENT_RECORDED");
        assertEquals(event.kind, "runtime_context");
        assertEquals(event.value.runId, childId);
        const observations = body.runtime_observations.observations;
        assertEquals(observations.length, 1);
        assertEquals(observations[0].kind, "execution_entry");
        assertEquals(observations[0].event_index, 0);
        assertExists(observations[0].occurrence_id);
        return entryReceipt();
      }
      assertEquals(url, `https://api.example.test/runs/${childId}/finalize`);
      order.push("finalize");
      assertEquals(headers.get("Authorization"), "Bearer child-invocation");
      assertEquals(headers.get("X-Veryfront-Run-Terminal-Token"), terminalToken);
      assertEquals(body, { status: "completed", output: { text: "brief" } });
      return Promise.resolve(json({ id: childId, status: "completed" }));
    };
    const result = await runner(send)({
      ...invocation,
      execute: () => {
        order.push("execute");
        assertEquals(typeof getActiveHostedRunEventWriterCapability(), "object");
        return Promise.resolve({ success: true, output: { text: "brief" }, executionTime: 1 });
      },
    });
    assertEquals(result.output, { text: "brief" });
    assertEquals(order, ["start", "admit", "entry", "execute", "finalize", "finish"]);
    assertEquals(getActiveHostedRunEventWriterCapability(), undefined);
  });

  for (const status of [403, 503]) {
    it(`requires a child entry acknowledgement before execution after HTTP ${status}`, async () => {
      const entries: string[] = [];
      let executions = 0;
      const send: typeof fetch = (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === `/runs/${parentId}/events`) return Promise.resolve(json({}));
        if (path === "/runs") return Promise.resolve(admission());
        const body = requestJsonBody(init);
        if (path === `/runs/${childId}/events`) {
          entries.push(body.runtime_observations.observations[0].occurrence_id);
          if (entries.length === 1) return Promise.resolve(json({}, status));
          return entryReceipt();
        }
        return Promise.resolve(json({ id: childId, status: body.status }));
      };
      const result = await runner(send)({
        ...invocation,
        execute: () => {
          executions++;
          return Promise.resolve({ success: true, output: "brief", executionTime: 1 });
        },
      });
      assertEquals(result.success, status === 503);
      assertEquals(executions, status === 503 ? 1 : 0);
      assertEquals(entries.length, status === 503 ? 2 : 1);
      assertEquals(new Set(entries).size, 1);
    });
  }

  for (
    const stored of [
      { text: "classified", data: { category: "billing" } },
      { text: "classified", object: { category: "billing" }, toolCalls: [], status: "completed" },
    ]
  ) {
    it(`restores structured workflow replay for downstream context ${JSON.stringify(stored)}`, async () => {
      const model = scriptedModel([{ text: "must not execute" }], { only: "generate" });
      const actualAgent = agent({
        id: "coordinator",
        model: "test/workflow",
        system: "Classify",
        skills: false,
        resolveModelTransport: () => ({ model }),
      });
      const consumed: unknown[] = [];
      const consumer = tool({
        id: "consume",
        description: "Consume classification",
        inputSchema: defineSchema((v) => v.object({ category: v.string() }))(),
        execute: (input) => {
          consumed.push(input);
          return input;
        },
      });
      const nodes: WorkflowNode[] = [
        step("research", { agent: actualAgent, input: "Classify" }),
        {
          ...step("consume", {
            tool: consumer,
            input: (context) => (context.research as { object: unknown }).object,
          }),
          dependsOn: ["research"],
        },
      ];
      const send: typeof fetch = (url) =>
        Promise.resolve(
          String(url).endsWith("/runs")
            ? admission(
              "completed",
              stored,
              childId,
              "run_child",
              parentId,
              "data" in stored && !("object" in stored) ? "text-data-v1" : undefined,
            )
            : json({}),
        );
      const run: WorkflowRun = {
        id: "run_parent",
        workflowId: "workflow",
        status: "running",
        input: {},
        context: { input: {} },
        nodeStates: {},
        currentNodes: [],
        checkpoints: [],
        pendingApprovals: [],
        createdAt: new Date(),
        sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
      };
      const outcome = await new DAGExecutor({
        stepExecutor: new StepExecutor({ runAgentNode: runner(send) }),
      }).execute(nodes, run);
      assertEquals(outcome.completed, true, JSON.stringify(outcome));
      assertEquals(consumed, [{ category: "billing" }]);
      assertEquals(model.callCount, 0);
    });
  }

  for (
    const { reply, matches, items, resumes, onAgent } of [
      { reply: "matches", matches: true, items: 300, resumes: true },
      { reply: "is too large to store", matches: true, items: 90_000, resumes: false },
      { reply: "does not match", matches: false, items: 0, resumes: false },
      { reply: "matches", matches: true, items: 300, resumes: true, onAgent: true },
      {
        reply: "is too large to store",
        matches: true,
        items: 90_000,
        resumes: false,
        onAgent: true,
      },
    ]
  ) {
    it(
      `checks the ${onAgent ? "agent" : "step"}'s outputSchema when the reply ${reply}`,
      async () => {
        const value = { included: Array.from({ length: items }, (_, index) => 120_000 + index) };
        // Gives another value each time it runs, like a schema that adds a time or an id.
        let checks = 0;
        const text = matches ? JSON.stringify(value) : '{"included":[12137,121_sentinel]}';
        const model = Object.assign(scriptedModel([{ text }], { only: "generate" }), {
          runtimeCapabilities: { structuredOutput: true },
        });
        const outputSchema = defineSchema((v) =>
          v.object({ included: v.array(v.number()) })
            .transform((report) => ({ ...report, check: ++checks }))
        )();
        const consumed: unknown[] = [];
        const nodes: WorkflowNode[] = [
          step("research", {
            agent: agent({
              id: "coordinator",
              model: "test/workflow",
              system: "List the numbers",
              skills: false,
              outputSchema: onAgent ? outputSchema : undefined,
              resolveModelTransport: () => ({ model }),
            }),
            input: "List",
            outputSchema: onAgent ? undefined : outputSchema,
          }),
          {
            ...step("consume", {
              tool: tool({
                id: "consume",
                description: "Consume the numbers",
                inputSchema: defineSchema((v) =>
                  v.object({ included: v.array(v.number()), check: v.number() })
                )(),
                execute: (input) => {
                  consumed.push(input);
                  return input;
                },
              }),
              input: (context) => (context.research as { object: unknown }).object,
            }),
            dependsOn: ["research"],
          },
        ];
        const finished: Record<string, unknown>[] = [];
        let terminal: Record<string, unknown> | undefined;
        let cursor = 0;
        const send: typeof fetch = (url, init) => {
          const path = new URL(String(url)).pathname;
          const body = requestJsonBody(init);
          if (path === `/runs/${parentId}/events`) {
            const [event] = body.events;
            if (event.type === "STEP_FINISHED") finished.push(event);
            return Promise.resolve(json({}));
          }
          if (path === "/runs") {
            return Promise.resolve(
              terminal
                ? admission(
                  "completed",
                  { text: terminal.final_text, data: terminal.output },
                  childId,
                  "run_child",
                  parentId,
                  "text-data-v1",
                )
                : admission(),
            );
          }
          if (path.endsWith("/events")) {
            cursor += body.events.length;
            return Promise.resolve(json({
              run_id: childId,
              latest_event_id: cursor,
              latest_external_event_sequence: cursor,
              appended_count: body.events.length,
            }));
          }
          terminal = body;
          return Promise.resolve(json({ id: childId, status: body.status }));
        };
        const execute = () =>
          new DAGExecutor({ stepExecutor: new StepExecutor({ runAgentNode: runner(send) }) })
            .execute(
              nodes,
              {
                id: "run_parent",
                workflowId: "workflow",
                status: "running",
                input: {},
                context: { input: {} },
                nodeStates: {},
                currentNodes: [],
                checkpoints: [],
                pendingApprovals: [],
                createdAt: new Date(),
                sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
              },
            );

        const outcome = await execute();

        const format = model.calls[0]?.responseFormat as {
          type?: string;
          schema?: { properties?: unknown };
        };
        assertEquals(format?.type, "json_schema");
        assertEquals(format?.schema?.properties, {
          included: { type: "array", items: { type: "number" } },
        });
        assertEquals(outcome.completed, matches, outcome.error);
        if (matches) {
          assertEquals(terminal?.status, "completed");
          assertEquals(JSON.stringify(terminal).includes('"captureStatus":"partial"'), !resumes);
          assertEquals(finished.map(({ status }) => status), ["completed"]);
          // A resumed workflow reads the finished child run. It does not ask the agent or run the
          // schema again.
          const checksWhenCompleted = checks;
          const resumed = await execute();
          const checked = { ...value, check: checksWhenCompleted };
          assertEquals(resumed.completed, resumes, resumed.error);
          assertEquals(finished.map(({ status }) => status), [
            "completed",
            resumes ? "completed" : "failed",
          ]);
          assertEquals(consumed, resumes ? [checked, checked] : [checked]);
          assertEquals(checks, checksWhenCompleted);
          if (!resumes) {
            assertStringIncludes(
              resumed.nodeStates.research?.error ?? "",
              "the value its outputSchema accepted was not stored in full",
            );
          }
        } else {
          const message =
            'The reply of agent "coordinator" did not match the outputSchema of step "research": the reply is not valid JSON';
          assertEquals([terminal?.status, terminal?.output], ["failed", undefined]);
          assertEquals(
            JSON.stringify(terminal).includes(JSON.stringify(message).slice(1, -1)),
            true,
          );
          assertEquals(JSON.stringify(terminal).includes("sentinel"), false);
          assertEquals(finished.map(({ status }) => status), ["failed"]);
          assertEquals(outcome.nodeStates.research?.error, message);
          assertEquals(consumed, []);
        }
        assertEquals(model.callCount, 1);
      },
    );
  }

  it("replays a text-only result when an agent with an outputSchema reaches its step limit", async () => {
    const text = "Partial prose";
    let lookups = 0;
    const model = Object.assign(
      scriptedModel([{
        content: [{ type: "text", text }, {
          type: "tool-call",
          toolCallId: "lookup-call",
          toolName: "stepLimitLookup",
          input: "{}",
        }],
        finishReason: "tool-calls",
      }], { only: "generate" }),
      { runtimeCapabilities: { structuredOutput: true } },
    );
    const node = step("research", {
      agent: agent({
        id: "coordinator",
        model: "test/workflow",
        system: "Look up a fact",
        skills: false,
        maxSteps: 1,
        outputSchema: defineSchema((v) => v.object({ fact: v.string() }))(),
        resolveModelTransport: () => ({ model }),
        tools: {
          stepLimitLookup: tool({
            id: "stepLimitLookup",
            description: "Look up a fact",
            inputSchema: defineSchema((v) => v.object({}))(),
            execute: () => {
              lookups++;
              return "found";
            },
          }),
        },
      }),
      input: "Find a fact",
    });
    let terminal: Record<string, unknown> | undefined;
    let cursor = 0;
    const send: typeof fetch = (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = requestJsonBody(init);
      if (path === `/runs/${parentId}/events`) return Promise.resolve(json({}));
      if (path === "/runs") {
        return Promise.resolve(
          terminal
            ? admission(
              "completed",
              { text: terminal.final_text },
              childId,
              "run_child",
              parentId,
              "text-data-v1",
            )
            : admission(),
        );
      }
      if (path.endsWith("/events")) {
        cursor += body.events.length;
        return Promise.resolve(json({
          run_id: childId,
          latest_event_id: cursor,
          latest_external_event_sequence: cursor,
          appended_count: body.events.length,
        }));
      }
      terminal = body;
      return Promise.resolve(json({ id: childId, status: body.status }));
    };
    const execute = () =>
      new StepExecutor({ runAgentNode: runner(send) }).execute(
        node,
        { input: {} },
        undefined,
        "run_parent",
      );

    const fresh = await execute();
    assertEquals(fresh.success, true, fresh.error);
    assertEquals(terminal, { status: "completed", final_text: text });

    const resumed = await execute();
    assertEquals(resumed.success, true, resumed.error);
    assertEquals(resumed.output, { text, status: "completed" });
    assertEquals([model.callCount, lookups], [1, 1]);
  });

  it("keeps repeated local agent nodes distinct across composite owners and loop iterations with stable replay", async () => {
    const model = scriptedModel([
      { text: "first" },
      { text: "second" },
      { text: "iteration-zero" },
      { text: "iteration-one" },
    ], { only: "generate" });
    const actualAgent = agent({
      id: "coordinator",
      model: "test/workflow",
      system: "Execute this step",
      skills: false,
      resolveModelTransport: () => ({ model }),
    });
    const child = (input: string) => step("research", { agent: actualAgent, input });
    const composite = (id: string, input: string): WorkflowNode => ({
      id,
      config: { type: "subWorkflow", workflow: { id: "nested", steps: [child(input)] } },
    });
    const nodes: WorkflowNode[] = [
      composite("first", "first-input"),
      { ...composite("second", "second-input"), dependsOn: ["first"] },
      {
        id: "repeat",
        dependsOn: ["second"],
        config: {
          type: "loop",
          maxIterations: 2,
          checkpoint: false,
          while: (_context, loop) => loop.iteration < 2,
          steps: (_context, loop) => [child(`iteration-${loop.iteration}`)],
        },
      },
    ];
    const records = new Map<
      string,
      { id: string; publicId: string; input: unknown; output: unknown; status: string }
    >();
    const starts = new Set<string>();
    const cursors = new Map<string, number>();
    const send: typeof fetch = (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = requestJsonBody(init);
      if (path === `/runs/${parentId}/events`) {
        starts.add(body.events[0].stepId);
        return Promise.resolve(json({}));
      }
      if (path === "/runs") {
        assertEquals(starts.has(body.node_id), true);
        const key = requestHeaders(init).get("Idempotency-Key")!;
        let record = records.get(key);
        if (!record) {
          const suffix = String(records.size + 1).padStart(12, "0");
          record = {
            id: `aaaaaaaa-aaaa-4aaa-8aaa-${suffix}`,
            publicId: `run_node_${suffix}`,
            input: body.input,
            output: null,
            status: "running",
          };
          records.set(key, record);
        }
        return Promise.resolve(admission(record.status, record.output, record.id, record.publicId));
      }
      const id = path.split("/")[2]!;
      if (path.endsWith("/events")) {
        const cursor = (cursors.get(id) ?? 0) + body.events.length;
        cursors.set(id, cursor);
        return Promise.resolve(
          json({
            run_id: id,
            latest_event_id: cursor,
            latest_external_event_sequence: cursor,
            appended_count: body.events.length,
          }),
        );
      }
      const record = [...records.values()].find((value) => value.id === id)!;
      record.status = body.status;
      record.output = body.output;
      return Promise.resolve(json({ id, status: body.status }));
    };
    const freshRun = (): WorkflowRun => ({
      id: "run_parent",
      workflowId: "workflow",
      status: "running",
      input: {},
      context: { input: {} },
      nodeStates: {},
      currentNodes: [],
      checkpoints: [],
      pendingApprovals: [],
      createdAt: new Date(),
      sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
    });
    const run = () =>
      new DAGExecutor({ stepExecutor: new StepExecutor({ runAgentNode: runner(send) }) }).execute(
        nodes,
        freshRun(),
      );
    assertEquals((await run()).completed, true);
    assertEquals(model.callCount, 4);
    assertEquals(records.size, 4);
    assertEquals([...records.values()].map((record) => record.input), [
      { text: "first-input" },
      { text: "second-input" },
      { text: "iteration-0" },
      { text: "iteration-1" },
    ]);
    assertEquals((await run()).completed, true);
    assertEquals(model.callCount, 4);
    assertEquals(records.size, 4);
  });

  it("distinguishes a deliberate composite retry from terminal child recovery replay", async () => {
    const model = scriptedModel([
      () => {
        throw new Error("Transient provider failure");
      },
      { text: "recovered" },
    ], { only: "generate" });
    const actualAgent = agent({
      id: "coordinator",
      model: "test/workflow",
      system: "Execute this step",
      skills: false,
      resolveModelTransport: () => ({ model }),
    });
    const child = (input: string) => step("research", { agent: actualAgent, input });
    const composite = (id: string, input: string): WorkflowNode => ({
      id,
      config: { type: "subWorkflow", workflow: { id: "nested", steps: [child(input)] } },
    });
    const nodes: WorkflowNode[] = [{
      ...composite("retrying", "input"),
      config: {
        type: "subWorkflow",
        workflow: { id: "nested", steps: [child("input")] },
        retry: { maxAttempts: 2, initialDelay: 1, maxDelay: 1, retryIf: () => true },
      },
    }];
    const records = new Map<
      string,
      { id: string; publicId: string; input: unknown; output: unknown; status: string }
    >();
    const starts = new Set<string>();
    const cursors = new Map<string, number>();
    const texts = new Map<string, string>();
    const send: typeof fetch = (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = requestJsonBody(init);
      if (path === `/runs/${parentId}/events`) {
        starts.add(body.events[0].stepId);
        return Promise.resolve(json({}));
      }
      if (path === "/runs") {
        assertEquals(starts.has(body.node_id), true);
        const key = requestHeaders(init).get("Idempotency-Key")!;
        let record = records.get(key);
        if (!record) {
          const suffix = String(records.size + 1).padStart(12, "0");
          record = {
            id: `aaaaaaaa-aaaa-4aaa-8aaa-${suffix}`,
            publicId: `run_node_${suffix}`,
            input: body.input,
            output: null,
            status: "running",
          };
          records.set(key, record);
        }
        return Promise.resolve(admission(record.status, record.output, record.id, record.publicId));
      }
      const id = path.split("/")[2]!;
      if (path.endsWith("/events")) {
        for (const event of body.events) {
          if (event.type === "TEXT_MESSAGE_CONTENT") {
            texts.set(id, (texts.get(id) ?? "") + event.delta);
          }
        }
        const cursor = (cursors.get(id) ?? 0) + body.events.length;
        cursors.set(id, cursor);
        return Promise.resolve(
          json({
            run_id: id,
            latest_event_id: cursor,
            latest_external_event_sequence: cursor,
            appended_count: body.events.length,
          }),
        );
      }
      const record = [...records.values()].find((value) => value.id === id)!;
      record.status = body.status;
      record.output = Object.hasOwn(body, "output") ? body.output : { text: texts.get(id) ?? "" };
      return Promise.resolve(json({ id, status: body.status }));
    };
    const freshRun = (): WorkflowRun => ({
      id: "run_parent",
      workflowId: "workflow",
      status: "running",
      input: {},
      context: { input: {} },
      nodeStates: {},
      currentNodes: [],
      checkpoints: [],
      pendingApprovals: [],
      createdAt: new Date(),
      sourceIntegrationPolicy: normalizeSourceIntegrationPolicy(undefined),
    });
    const run = () =>
      new DAGExecutor({ stepExecutor: new StepExecutor({ runAgentNode: runner(send) }) }).execute(
        nodes,
        freshRun(),
      );
    assertEquals((await run()).completed, true);
    assertEquals(model.callCount, 2);
    assertEquals(records.size, 2);
    assertEquals([...records.values()].map((record) => record.status), ["failed", "completed"]);
    const completedOutput = [...records.values()][1]!.output;
    assertEquals(
      completedOutput && typeof completedOutput === "object" && "text" in completedOutput
        ? completedOutput.text
        : undefined,
      "recovered",
    );
    const admittedKeys = [...records.keys()];
    assertEquals((await run()).completed, true);
    assertEquals(
      model.callCount,
      2,
      "recovery must replay both terminal attempts without execution",
    );
    assertEquals([...records.keys()], admittedKeys);
  });

  it("redacts and bounds provider errors before durable failure persistence", async () => {
    let persisted: { code: string; message: string } | undefined;
    const send: typeof fetch = (url, init) => {
      const path = new URL(String(url)).pathname;
      if (String(url).endsWith(`/runs/${childId}/events`)) return entryReceipt();
      if (path === `/runs/${parentId}/events`) return Promise.resolve(json({}));
      if (path === "/runs") return Promise.resolve(admission());
      assertEquals(path, `/runs/${childId}/finalize`);
      const body = requestJsonBody(init);
      assertEquals(body.status, "failed");
      persisted = body.error;
      return Promise.resolve(json({ id: childId, status: "failed" }));
    };
    const result = await runner(send)({
      ...invocation,
      execute: () =>
        Promise.reject(
          new Error(
            `Provider request https://placeholder-user:placeholder-password@example.test failed ${
              "x".repeat(6000)
            }`,
          ),
        ),
    });
    assertEquals(result.success, false);
    assertEquals(persisted?.code, "WORKFLOW_AGENT_STEP_FAILED");
    assertEquals(typeof persisted?.message, "string");
    assertEquals(persisted!.message.includes("placeholder-password"), false);
    assertEquals(persisted!.message.includes("[REDACTED]"), true);
    assertEquals(persisted!.message.length <= 2048, true);
    assertEquals(result.error, persisted!.message);
  });

  for (const staleAuthority of [false, true]) {
    it(`settles admitted local work before cancellation and preserves stale authority refusal (${staleAuthority})`, async () => {
      const controller = new AbortController();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let stopped = false;
      let status = "running";
      let terminals = 0;
      const finishes: string[] = [];
      const send: typeof fetch = (url, init) => {
        const path = new URL(String(url)).pathname;
        if (String(url).endsWith(`/runs/${childId}/events`)) return entryReceipt();
        if (path === `/runs/${parentId}/events`) {
          const event = requestJsonBody(init).events[0];
          if (event.type === "STEP_FINISHED") finishes.push(event.status);
          return Promise.resolve(json({}));
        }
        if (path === "/runs") return Promise.resolve(admission());
        assertEquals(path, `/runs/${childId}/cancel`);
        assertEquals(stopped, true, "terminal write must follow actual local settlement");
        const headers = requestHeaders(init);
        assertEquals(headers.get("Authorization"), "Bearer child-invocation");
        assertEquals(headers.get("X-Veryfront-Run-Terminal-Token"), terminalToken);
        terminals++;
        if (staleAuthority) return Promise.resolve(json({ code: "AUTHORIZATION_DENIED" }, 403));
        status = "cancelled";
        return Promise.resolve(json({ id: childId, status }));
      };
      const execution = runner(send)({
        ...invocation,
        signal: controller.signal,
        execute: async () => {
          entered.resolve();
          await release.promise;
          stopped = true;
          return { success: true, output: "late output", executionTime: 0 };
        },
      });
      await entered.promise;
      controller.abort(new Error("Workflow cancelled"));
      await Promise.resolve();
      await Promise.resolve();
      assertEquals([status, terminals], ["running", 0]);
      release.resolve();
      if (staleAuthority) {
        await assertRejects(() => execution, Error, "403");
        assertEquals(status, "running");
      } else {
        assertEquals((await execution).success, false);
        assertEquals(status, "cancelled");
      }
      assertEquals(terminals, 1);
      // The node's end is recorded after the abort, on a signal of its own.
      assertEquals(finishes, ["cancelled"]);
    });
  }

  it("keeps root IDs readable and reserves nested IDs without collisions or unstable replay", async () => {
    const identities: string[] = [];
    const keys: string[] = [];
    let started = "";
    const send: typeof fetch = (url, init) => {
      const body = requestJsonBody(init);
      if (String(url).endsWith("/events")) {
        started = body.events[0].stepId;
        return Promise.resolve(json({}));
      }
      assertEquals(body.node_id, started);
      identities.push(body.node_id);
      keys.push(requestHeaders(init).get("Idempotency-Key")!);
      return Promise.resolve(admission("completed", "stored"));
    };
    const execute = () => {
      throw new Error("Terminal replay must not execute");
    };
    const run = runner(send);
    await run({ ...invocation, execute });
    const nested = {
      ...invocation,
      executionPath: [
        JSON.stringify(["subWorkflow", "a/b"]),
        JSON.stringify(["iteration", "repeat_iter_0"]),
      ],
      execute,
    };
    await run(nested);
    await run(nested);
    await run({ ...invocation, nodeId: identities[1]!, execute });
    await run({
      ...nested,
      executionPath: [
        JSON.stringify(["subWorkflow", "a"]),
        JSON.stringify(["subWorkflow", "b"]),
        JSON.stringify(["iteration", "repeat_iter_0"]),
      ],
    });
    assertEquals(identities[0], "research");
    assertEquals(identities[1], identities[2]);
    assertEquals(keys[1], keys[2]);
    assertEquals(new Set(identities).size, 4);
    assertEquals(identities.every((id) => id.length <= 128), true);
    assertEquals(keys.every((key) => key.length <= 128), true);
  });

  it("mirrors the actual Agent.generate text, reasoning and ordinary tool turn without changing provider execution", async () => {
    const events: Record<string, unknown>[] = [];
    let cursor = 0;
    let toolExecutions = 0;
    const model = scriptedModel([
      {
        content: [{ type: "reasoning", text: "Inspect facts" }, {
          type: "text",
          text: "Looking up",
        }, {
          type: "tool-call",
          toolCallId: "lookup-call",
          toolName: "lookup",
          input: '{"query":"brief"}',
        }],
        finishReason: "tool-calls",
      },
      { text: "Finished brief" },
    ], { only: "generate" });
    const nestedModel = scriptedModel([{ text: "Private nested output" }], { only: "generate" });
    const nestedAgent = agent({
      id: "nested-helper",
      model: "test/nested",
      system: "Internal helper",
      skills: false,
      resolveModelTransport: () => ({ model: nestedModel }),
    });
    const actualAgent = agent({
      id: "workflow-projection-agent",
      model: "test/workflow",
      system: "Use lookup",
      skills: false,
      maxSteps: 3,
      resolveModelTransport: () => ({ model }),
      tools: {
        lookup: tool({
          id: "lookup",
          description: "Lookup",
          inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
          execute: async () => {
            toolExecutions++;
            await nestedAgent.generate({ input: "Internal work" });
            return { fact: "known" };
          },
        }),
      },
    });
    const send: typeof fetch = (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = requestJsonBody(init);
      if (path === `/runs/${parentId}/events`) return Promise.resolve(json({}));
      if (path === "/runs") return Promise.resolve(admission());
      if (path.endsWith("/events")) {
        events.push(...body.events);
        cursor += body.events.length;
        return Promise.resolve(
          json({
            run_id: childId,
            latest_event_id: cursor,
            latest_external_event_sequence: cursor,
            appended_count: body.events.length,
          }),
        );
      }
      return Promise.resolve(json({ id: childId, status: body.status }));
    };
    const executor = new StepExecutor({ runAgentNode: runner(send) });
    const result = await executor.execute(
      step("research", { agent: actualAgent, input: "Produce brief" }),
      { input: {} },
      undefined,
      "run_parent",
    );
    assertEquals(result.success, true);
    assertEquals([model.callCount, toolExecutions], [2, 1]);
    const contexts = events.filter((event) => event.kind === "runtime_context");
    assertEquals(contexts.length, 1);
    assertExists(contexts[0]);
    const context = contexts[0].value as Record<string, string>;
    assertEquals(context.runId, childId);
    assertExists(context.currentTimeUtc);
    assertEquals(context.currentDateUtc, context.currentTimeUtc.slice(0, 10));
    assertEquals(context.runStartedAtUtc, context.currentTimeUtc);
    for (const prompt of model.systemPrompts()) {
      assertEquals(prompt.includes(`run_id: ${childId}`), true);
      assertEquals(prompt.includes(`current_time_utc: ${context.currentTimeUtc}`), true);
      assertEquals(prompt.includes(`current_date_utc: ${context.currentDateUtc}`), true);
      assertEquals(prompt.includes(`run_started_at_utc: ${context.runStartedAtUtc}`), true);
    }
    assertEquals(
      events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta),
      ["Looking up", "Finished brief"],
    );
    assertEquals(
      events.filter((event) => event.type === "REASONING_MESSAGE_CONTENT").map((event) =>
        event.delta
      ),
      ["Inspect facts"],
    );
    assertEquals(
      events.filter((event) => event.type === "TOOL_CALL_START").map((event) => event.toolCallId),
      ["lookup-call"],
    );
    assertEquals(
      events.filter((event) => event.type === "TOOL_CALL_RESULT").map((event) => event.toolCallId),
      ["lookup-call"],
    );
  });

  for (const terminalReplay of [false, true]) {
    it(`persists coordinator evidence and settles its child (terminal replay: ${terminalReplay})`, async () => {
      const grandchildId = "44444444-4444-4444-8444-444444444444";
      let childBinding: ReturnType<typeof getRuntimeObservationWriterBinding>;
      let parentSink: ReturnType<typeof getActiveRunEventSink>;
      const order: string[] = [];
      const counts = new Map<string, number>();
      const send: typeof fetch = (url, init) => {
        const path = new URL(String(url)).pathname;
        const body = requestJsonBody(init);
        if (path === `/runs/${parentId}/events`) return Promise.resolve(json({}));
        if (path.endsWith("/events")) {
          const id = path.split("/")[2]!;
          const events = body.events;
          for (const event of events) {
            if (event.type === "TOOL_CALL_START") {
              assertEquals(id, childId);
              assertEquals(event.toolCallId, "call-research");
              assertEquals(event.toolCallName, "invoke_agent");
              order.push("tool-evidence");
            }
            if (event.type === "TEXT_MESSAGE_CONTENT") order.push("child-text");
          }
          const count = (counts.get(id) ?? 0) + events.length;
          counts.set(id, count);
          return Promise.resolve(
            json({
              run_id: id,
              latest_event_id: count,
              latest_external_event_sequence: count,
              appended_count: events.length,
            }),
          );
        }
        if (path === "/runs") {
          if (body.node_id) return Promise.resolve(admission());
          assertEquals(order.includes("tool-evidence"), true);
          assertEquals(body.parent_run_id, childId);
          assertEquals(body.tool_call_id, "call-research");
          assertEquals(body.target.id, "brief-research");
          order.push("admit-research");
          if (terminalReplay) {
            return Promise.resolve(json(
              {
                id: grandchildId,
                project_id: "11111111-1111-4111-8111-111111111111",
                parent_run_id: childId,
                target: { type: "agent", id: "brief-research" },
                conversation_id: conversationId,
                output_message_id: "44444444-4444-4444-8444-444444444444",
                status: "completed",
                output: { text: "Finding", toolCalls: 0, status: "completed" },
              },
              202,
              { "Cache-Control": "no-store" },
            ));
          }
          return Promise.resolve(admission("running", null, grandchildId, "run_research"));
        }
        order.push(path.includes(grandchildId) ? "finish-research" : "finish-coordinator");
        return Promise.resolve(json({ id: path.split("/")[2], status: body.status }));
      };
      const result = await runner(send)({
        ...invocation,
        execute: async () => {
          parentSink = getActiveRunEventSink();
          await observeGeneratedAgentTurn("coordinator-message", {
            text: "",
            toolCalls: [{
              toolCallId: "call-research",
              toolName: "invoke_agent",
              input: { agent_id: "brief-research", prompt: "Research" },
            }],
          });
          const output = await executeLocalChild({
            agentId: "brief-research",
            input: "Research",
            toolName: "invoke_agent",
            toolInput: { agent_id: "brief-research", prompt: "Research" },
            context: { toolCallId: "call-research" },
            execute: async (control) => {
              const childSink = getActiveRunEventSink();
              assertEquals(childSink === parentSink, false);
              childBinding = getRuntimeObservationWriterBinding(childSink);
              assertEquals(childBinding?.scope.canonicalRunId, grandchildId);
              childBinding?.assertActive();
              order.push("local-research");
              await control?.onEvent?.({ type: "text-start", id: "text" });
              await control?.onEvent?.({ type: "text-delta", id: "text", delta: "Finding" });
              await control?.onEvent?.({ type: "text-end", id: "text" });
              return { text: "Finding", toolCalls: 0, status: "completed" };
            },
          });
          return { success: true, output, executionTime: 0 };
        },
      });
      assertEquals(result.success, true);
      if (terminalReplay) {
        assertEquals(childBinding, undefined);
        assertEquals(result.output, { text: "Finding", toolCalls: 0, status: "completed" });
      } else {
        assertExists(childBinding);
        assertThrows(() => childBinding!.assertActive(), Error, "no longer active");
      }
      assertEquals(
        order,
        terminalReplay ? ["tool-evidence", "admit-research", "child-text", "finish-coordinator"] : [
          "tool-evidence",
          "admit-research",
          "local-research",
          "child-text",
          "finish-research",
          "child-text",
          "finish-coordinator",
        ],
      );
    });
  }

  for (const staleAuthority of [false, true]) {
    it(`settles timed-out delegated execution before terminal persistence (stale authority: ${staleAuthority})`, async () => {
      const attempt = new AbortController();
      const grandchildId = "44444444-4444-4444-8444-444444444444";
      const cursors = new Map<string, number>();
      const states = new Map<string, string>();
      let started!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release!: () => void;
      const settle = new Promise<void>((resolve) => {
        release = resolve;
      });
      let stopped = false;
      const send: typeof fetch = (url, init) => {
        const path = new URL(String(url)).pathname;
        const body = requestJsonBody(init);
        if (path === "/runs") {
          states.set(body.node_id ? childId : grandchildId, "running");
          return Promise.resolve(
            body.node_id ? admission() : admission("running", null, grandchildId, "run_research"),
          );
        }
        if (path.endsWith("/events")) {
          const id = path.split("/")[2]!;
          const cursor = (cursors.get(id) ?? 0) + body.events.length;
          cursors.set(id, cursor);
          return Promise.resolve(
            json({
              run_id: id,
              latest_event_id: cursor,
              latest_external_event_sequence: cursor,
              appended_count: body.events.length,
            }),
          );
        }
        const id = path.split("/")[2]!;
        assertEquals(stopped, true, "terminal persistence follows actual local settlement");
        if (id === childId && states.get(grandchildId) === "running") {
          return Promise.resolve(json({ code: "RUN_DESCENDANTS_ACTIVE" }, 409));
        }
        if (path.endsWith("/cancel") && staleAuthority) {
          return Promise.resolve(
            json({ code: "PERMISSION_ERROR", message: "Generation replaced" }, 403),
          );
        }
        const status = path.endsWith("/cancel") ? "cancelled" : body.status;
        states.set(id, status);
        return Promise.resolve(json({ id, status }));
      };
      let childSawAbort = false;
      const running = runner(send)({
        ...invocation,
        execute: async () => {
          await observeGeneratedAgentTurn("attempt-message", {
            text: "",
            toolCalls: [{
              toolCallId: "attempt-tool",
              toolName: "invoke_agent",
              input: { agent_id: "brief-research" },
            }],
          });
          const output = await executeLocalChild({
            agentId: "brief-research",
            input: "Research",
            toolName: "invoke_agent",
            toolInput: { agent_id: "brief-research" },
            context: { toolCallId: "attempt-tool", abortSignal: attempt.signal },
            execute: async (control) => {
              attempt.abort(new Error("Step timeout"));
              childSawAbort = control?.signal?.aborted === true;
              started();
              await settle;
              stopped = true;
              control?.signal?.throwIfAborted();
              return { text: "Should stop", toolCalls: 0, status: "completed" };
            },
          });
          return { success: true, output, executionTime: 0 };
        },
      });
      await entered;
      await Promise.resolve();
      assertEquals(states.get(grandchildId), "running");
      release();
      if (staleAuthority) {
        await assertRejects(() => running);
        assertEquals(
          states.get(grandchildId),
          "running",
          "a refused stale generation cannot overwrite durable state",
        );
        assertEquals(
          states.get(childId),
          "running",
          "active descendant policy remains authoritative",
        );
      } else {
        const result = await running;
        assertEquals(states.get(grandchildId), "cancelled");
        assertEquals(states.get(childId), "failed");
        assertEquals(result.success, false);
      }
      assertEquals(childSawAbort, true);
    });
  }

  for (const delegationTool of ["invoke_agent", "veryfront__invoke_agent"]) {
    it(`keeps concurrent ${delegationTool} children and their tool-call authority isolated`, async () => {
      const parentB = "55555555-5555-4555-8555-555555555555";
      const childB = "66666666-6666-4666-8666-666666666666";
      const leafA = "77777777-7777-4777-8777-777777777777";
      const leafB = "88888888-8888-4888-8888-888888888888";
      const seen: string[] = [];
      const cursors = new Map<string, number>();
      let entered = 0;
      let release!: () => void;
      const together = new Promise<void>((resolve) => {
        release = resolve;
      });
      const send: typeof fetch = (url, init) => {
        const path = new URL(String(url)).pathname;
        const body = requestJsonBody(init);
        const headers = requestHeaders(init);
        if (path.endsWith("/events")) {
          const id = path.split("/")[2]!;
          const cursor = (cursors.get(id) ?? 0) + body.events.length;
          cursors.set(id, cursor);
          return Promise.resolve(
            json({
              run_id: id,
              latest_event_id: cursor,
              latest_external_event_sequence: cursor,
              appended_count: body.events.length,
            }),
          );
        }
        if (path === "/runs") {
          if (body.node_id) {
            const second = body.parent_run_id === parentB;
            assertEquals(
              headers.get("Authorization"),
              second ? "Bearer parent-b" : "Bearer parent-invocation",
            );
            return Promise.resolve(
              admission(
                "running",
                null,
                second ? childB : childId,
                second ? "run_child_b" : "run_child",
              ),
            );
          }
          seen.push(`${body.parent_run_id}:${body.tool_call_id}:${body.target.id}`);
          const second = body.target.id === "leaf-b";
          assertEquals(body.parent_run_id, second ? childB : childId);
          const token = headers.get("X-Veryfront-Run-Terminal-Token")!;
          assertEquals(JSON.parse(atob(token.split(".")[1]!)).canonicalRunId, body.parent_run_id);
          return Promise.resolve(
            admission(
              "running",
              null,
              second ? leafB : leafA,
              second ? "run_leaf_b" : "run_leaf_a",
            ),
          );
        }
        return Promise.resolve(json({ id: path.split("/")[2], status: body.status }));
      };
      const execute = (target: string) => async () => {
        if (++entered === 2) release();
        await together;
        await observeGeneratedAgentTurn(`message-${target}`, {
          text: "",
          toolCalls: [{
            toolCallId: "same-tool-id",
            toolName: delegationTool,
            input: { agent_id: target },
          }],
        });
        const output = await executeLocalChild({
          agentId: target,
          input: target,
          toolName: delegationTool,
          toolInput: { agent_id: target },
          context: { toolCallId: "same-tool-id" },
          execute: () => Promise.resolve({ text: target, status: "completed", toolCalls: 0 }),
        });
        return { success: true, output, executionTime: 0 };
      };
      const second = createWorkflowAgentNodeRunner({
        runId: "run_parent_b",
        projectId: "11111111-1111-4111-8111-111111111111",
        apiUrl: "https://api.example.test",
        fetch: send,
        authToken: "parent-b",
        eventToken: encode({
          tokenUse: "run_event_writer",
          runId: "run_parent_b",
          projectId: "11111111-1111-4111-8111-111111111111",
          projectExecutionAttempt: {
            canonicalRunId: parentB,
            workerId: "worker-b",
            attemptId: "attempt-b",
          },
        }),
      });
      const results = await Promise.all([
        runner(send)({ ...invocation, execute: execute("leaf-a") }),
        second({ ...invocation, runId: "run_parent_b", execute: execute("leaf-b") }),
      ]);
      assertEquals(results.map((value) => value.success), [true, true]);
      assertEquals(
        seen.sort(),
        [`${childId}:same-tool-id:leaf-a`, `${childB}:same-tool-id:leaf-b`].sort(),
      );
    });
  }

  it("refuses invented and mismatched tool invocations before child admission", async () => {
    for (const declared of [undefined, "different-agent"]) {
      let admissions = 0;
      let localExecutions = 0;
      let cursor = 0;
      const send: typeof fetch = (url, init) => {
        const path = new URL(String(url)).pathname;
        const body = requestJsonBody(init);
        if (path === `/runs/${parentId}/events`) return Promise.resolve(json({}));
        if (path === "/runs") {
          admissions++;
          return Promise.resolve(admission());
        }
        if (path.endsWith("/events")) {
          cursor += body.events.length;
          return Promise.resolve(
            json({
              run_id: childId,
              latest_event_id: cursor,
              latest_external_event_sequence: cursor,
              appended_count: body.events.length,
            }),
          );
        }
        return Promise.resolve(json({ id: childId, status: body.status }));
      };
      const result = await runner(send)({
        ...invocation,
        execute: async () => {
          if (declared) {
            await observeGeneratedAgentTurn("message", {
              text: "",
              toolCalls: [{
                toolCallId: "invented",
                toolName: "invoke_agent",
                input: { agent_id: declared },
              }],
            });
          }
          await executeLocalChild({
            agentId: "research",
            input: "Do work",
            toolName: "invoke_agent",
            toolInput: {},
            context: { toolCallId: "invented" },
            execute: () => {
              localExecutions++;
              return Promise.resolve({ text: "wrong", status: "completed", toolCalls: 0 });
            },
          });
          return { success: true, output: "wrong", executionTime: 0 };
        },
      });
      assertEquals(result.success, false);
      assertEquals(result.error?.includes("no matching admitted tool invocation"), true);
      assertEquals([admissions, localExecutions], [1, 0]);
    }
  });

  for (
    const { toolName, toolInput, agentId, admitted } of [
      {
        toolName: "research",
        toolInput: { input: "Do work" },
        agentId: "research",
        admitted: true,
      },
      {
        toolName: "agent_research",
        toolInput: { input: "Do work" },
        agentId: "agent_research",
        admitted: true,
      },
      {
        toolName: "research",
        toolInput: { agent_id: " research ", input: "Do work" },
        agentId: "research",
        admitted: true,
      },
      {
        toolName: "research",
        toolInput: { agent_id: "different-agent", input: "Do work" },
        agentId: "research",
        admitted: false,
      },
      {
        toolName: "researcher",
        toolInput: { input: "Do work" },
        agentId: "research",
        admitted: false,
      },
    ]
  ) {
    it(`${admitted ? "admits" : "refuses"} nested agent ${agentId} delegated through tool ${toolName} with ${JSON.stringify(toolInput)}`, async () => {
      const grandchildId = "44444444-4444-4444-8444-444444444444";
      const contexts: string[] = [];
      const targets: string[] = [];
      let localExecutions = 0;
      const cursors = new Map<string, number>();
      const send: typeof fetch = (url, init) => {
        const path = new URL(String(url)).pathname;
        const body = requestJsonBody(init);
        if (path === `/runs/${parentId}/events`) return Promise.resolve(json({}));
        if (path === "/runs") {
          if (body.node_id) return Promise.resolve(admission());
          assertEquals(body.parent_run_id, childId);
          assertEquals(body.tool_call_id, "call-research");
          targets.push(body.target.id);
          return Promise.resolve(admission("running", null, grandchildId, "run_research"));
        }
        const id = path.split("/")[2]!;
        if (path.endsWith("/events")) {
          for (const event of body.events) {
            if (event.kind === "runtime_context") contexts.push(id);
          }
          const cursor = (cursors.get(id) ?? 0) + body.events.length;
          cursors.set(id, cursor);
          return Promise.resolve(
            json({
              run_id: id,
              latest_event_id: cursor,
              latest_external_event_sequence: cursor,
              appended_count: body.events.length,
            }),
          );
        }
        return Promise.resolve(json({ id, status: body.status }));
      };
      const result = await runner(send)({
        ...invocation,
        execute: async () => {
          await observeGeneratedAgentTurn("message", {
            text: "",
            toolCalls: [{ toolCallId: "call-research", toolName, input: toolInput }],
          });
          const output = await executeLocalChild({
            agentId,
            input: "Do work",
            toolName,
            toolInput,
            context: { toolCallId: "call-research" },
            execute: async (control) => {
              localExecutions++;
              await control?.onEvent?.({
                type: "data-veryfront.runtime_context",
                data: { runId: grandchildId },
              });
              return { text: "Finding", status: "completed", toolCalls: 0 };
            },
          });
          return { success: true, output, executionTime: 0 };
        },
      });
      if (admitted) {
        assertEquals(result.error, undefined);
        assertEquals(result.output, { text: "Finding", toolCalls: 0, status: "completed" });
      } else {
        assertEquals(result.success, false);
        assertEquals(result.error?.includes("no matching admitted tool invocation"), true);
      }
      assertEquals(contexts, admitted ? [childId, grandchildId] : [childId]);
      assertEquals([targets, localExecutions], admitted ? [[agentId], 1] : [[], 0]);
    });
  }

  it("finishes a failed agent node with its error and an unchanged step result", async () => {
    const finishes: unknown[] = [];
    const send: typeof fetch = (url, init) => {
      const body = requestJsonBody(init);
      if (String(url).endsWith(`/runs/${childId}/events`)) return entryReceipt();
      if (String(url).endsWith(`/runs/${parentId}/events`)) {
        if (body.events[0].type === "STEP_FINISHED") finishes.push(...body.events);
        return Promise.resolve(json({}));
      }
      if (String(url).endsWith("/runs")) return Promise.resolve(admission());
      return Promise.resolve(json({ id: childId, status: body.status }));
    };
    const result = await runner(send)({
      ...invocation,
      execute: () =>
        Promise.resolve({ success: false, error: "Model refused the brief", executionTime: 1 }),
    });
    assertEquals(result.success, false);
    assertEquals(finishes, [{
      type: "STEP_FINISHED",
      stepId: "research",
      stepName: "research",
      status: "failed",
      errorMessage: result.error,
    }]);
    assertExists(result.error);
  });

  it("finishes an agent node whose child admission is refused", async () => {
    const finishes: unknown[] = [];
    const send: typeof fetch = (url, init) => {
      const body = requestJsonBody(init);
      if (String(url).endsWith(`/runs/${parentId}/events`)) {
        if (body.events[0].type === "STEP_FINISHED") finishes.push(...body.events);
        return Promise.resolve(json({}));
      }
      return Promise.resolve(json({ detail: "refused" }, 403));
    };
    const error = await assertRejects(() =>
      runner(send)({
        ...invocation,
        execute: () => {
          throw new Error("must not execute");
        },
      })
    );
    assertEquals(finishes, [{
      type: "STEP_FINISHED",
      stepId: "research",
      stepName: "research",
      status: "failed",
      errorMessage: (error as Error).message,
    }]);
  });

  for (
    const lost of [
      { name: "is refused", respond: () => Promise.resolve(json({}, 500)) },
      { name: "never arrives", respond: () => Promise.reject(new TypeError("network down")) },
    ]
  ) {
    it(`keeps the agent node's result when its finish ${lost.name}`, async () => {
      let finishAttempts = 0;
      const send: typeof fetch = (url, init) => {
        const body = requestJsonBody(init);
        if (String(url).endsWith(`/runs/${childId}/events`)) return entryReceipt();
        if (String(url).endsWith(`/runs/${parentId}/events`)) {
          if (body.events[0].type === "STEP_STARTED") return Promise.resolve(json({}));
          finishAttempts++;
          return lost.respond();
        }
        if (String(url).endsWith("/runs")) return Promise.resolve(admission());
        return Promise.resolve(json({ id: childId, status: "completed" }));
      };
      const result = await runner(send)({
        ...invocation,
        execute: () =>
          Promise.resolve({ success: true, output: { text: "brief" }, executionTime: 1 }),
      });
      assertEquals(result.output, { text: "brief" });
      assertEquals(finishAttempts, 1);
    });
  }

  it("does not admit or execute when durable node start is refused", async () => {
    let calls = 0;
    await assertRejects(
      () =>
        runner(() => {
          calls++;
          return Promise.resolve(json({}, 403));
        })({
          ...invocation,
          execute: () => {
            throw new Error("must not execute");
          },
        }),
      Error,
      "Workflow node start failed",
    );
    assertEquals(calls, 1);
  });

  it("replays a bound terminal result without execution credentials", async () => {
    const output = { text: "durable" };
    let calls = 0;
    const result = await runner(() =>
      Promise.resolve(
        ++calls === 1 ? json({}) : json(
          {
            id: childId,
            project_id: "11111111-1111-4111-8111-111111111111",
            parent_run_id: parentId,
            target: { type: "agent", id: "coordinator" },
            status: "completed",
            output,
            conversation_id: conversationId,
            output_message_id: "44444444-4444-4444-8444-444444444444",
          },
          202,
          { "Cache-Control": "no-store" },
        ),
      )
    )({
      ...invocation,
      execute: () => {
        throw new Error("must not execute");
      },
    });
    assertEquals(result, {
      success: true,
      output,
      executionTime: 0,
    });
    // Node start, child admission, node finish.
    assertEquals(calls, 3);
  });

  it("replays completed child output without local execution or finalization", async () => {
    const output = { text: "durable", object: { answer: 42 } };
    let calls = 0;
    const result = await runner(() =>
      Promise.resolve(++calls === 1 ? json({}) : admission("completed", output))
    )({
      ...invocation,
      execute: () => {
        throw new Error("must not execute");
      },
    });
    assertEquals(result, {
      success: true,
      output,
      executionTime: 0,
    });
    // Node start, child admission, node finish.
    assertEquals(calls, 3);
  });

  for (const version of [6, 7, 8]) {
    it(`accepts UUIDv${version} canonical parent routing hints`, async () => {
      const id = `11111111-1111-${version}111-8111-111111111111`;
      const token = encode({
        tokenUse: "run_event_writer",
        runId: "run_parent",
        projectId: "11111111-1111-4111-8111-111111111111",
        projectExecutionAttempt: { canonicalRunId: id, workerId: "worker", attemptId: "attempt" },
      });
      let requests = 0;
      const send: typeof fetch = (url, init) => {
        requests++;
        if (String(url).endsWith("/events")) {
          assertEquals(new URL(String(url)).pathname, `/runs/${id}/events`);
          return Promise.resolve(json({}));
        }
        assertEquals(requestJsonBody(init).parent_run_id, id);
        return Promise.resolve(admission("completed", "stored", childId, "run_child", id));
      };
      const result = await runner(send, token)({
        ...invocation,
        execute: () => {
          throw new Error("Must replay");
        },
      });
      assertEquals(result.output, "stored");
      assertEquals(requests, 3);
    });
  }

  it("rejects embedded UUIDs rather than routing a partial match", async () => {
    const token = encode({
      tokenUse: "run_event_writer",
      runId: "run_parent",
      projectId: "11111111-1111-4111-8111-111111111111",
      projectExecutionAttempt: {
        canonicalRunId: `prefix-${parentId}`,
        workerId: "worker",
        attemptId: "attempt",
      },
    });
    await assertRejects(() =>
      runner(() => {
        throw new Error("Must not send");
      }, token)({
        ...invocation,
        execute: () => {
          throw new Error("Must not execute");
        },
      })
    );
  });

  it("rejects mismatched or missing parent routing authority before HTTP", async () => {
    for (
      const token of [
        "",
        encode({
          tokenUse: "run_event_writer",
          runId: "foreign",
          projectId: "11111111-1111-4111-8111-111111111111",
          projectExecutionAttempt: {
            canonicalRunId: parentId,
            workerId: "worker",
            attemptId: "attempt",
          },
        }),
      ]
    ) {
      await assertRejects(
        () =>
          runner(() => {
            throw new Error("must not send");
          }, token)({
            ...invocation,
            execute: () => {
              throw new Error("must not execute");
            },
          }),
        Error,
        "current run authority",
      );
    }
  });
});

describe("private workflow inherited execution response", () => {
  const binding = {
    projectId: "11111111-1111-4111-8111-111111111111",
    parentRunId: parentId,
    agentId: "coordinator",
    apiUrl: "https://api.example.test",
    fetch,
  };
  const projection = {
    version: 1,
    canonicalRunId: childId,
    parentRunId: parentId,
    projectId: "11111111-1111-4111-8111-111111111111",
    agentId: "coordinator",
    status: "running",
    conversationId,
    outputMessageId: "44444444-4444-4444-8444-444444444444",
    dispatchNonce: "nonce",
  };
  const privateResponse = (body: unknown) => {
    const headers = new Headers(admission().headers);
    headers.set("Content-Type", "application/vnd.veryfront.inherited-run+json");
    return new Response(JSON.stringify(body), { status: 202, headers });
  };
  it("binds private routing without requiring a public resource", async () => {
    const run = await acceptWorkflowInheritedRunAdmission(privateResponse(projection), binding);
    assertEquals("canonicalRunId" in run && run.canonicalRunId, childId);
    assertEquals("conversationId" in run && run.conversationId, conversationId);
  });
  for (const status of ["completed", "failed", "cancelled"] as const) {
    it(`retains private ${status} result without restoring execution`, async () => {
      const error = { code: "CHILD_FAILED", message: "Stored failure" };
      const result = await acceptWorkflowInheritedRunAdmission(
        privateResponse({
          ...projection,
          status,
          output: { text: "stored result" },
          ...(status === "failed" ? { error } : {}),
        }),
        binding,
      );
      assertEquals(result, {
        terminalReceipt: {
          status,
          output: { text: "stored result" },
          ...(status === "failed" ? { error } : {}),
        },
      });
    });
  }
  it("treats a null private error as absent", async () => {
    const run = await acceptWorkflowInheritedRunAdmission(
      privateResponse({ ...projection, error: null }),
      binding,
    );
    assertEquals("canonicalRunId" in run && run.canonicalRunId, childId);
    const result = await acceptWorkflowInheritedRunAdmission(
      privateResponse({ ...projection, status: "completed", output: "done", error: null }),
      binding,
    );
    assertEquals(result, { terminalReceipt: { status: "completed", output: "done" } });
  });
  it("rejects terminal projection without its durable result", async () => {
    await assertRejects(
      () =>
        acceptWorkflowInheritedRunAdmission(
          privateResponse({ ...projection, status: "completed" }),
          binding,
        ),
      Error,
      "binding mismatch",
    );
  });
  for (
    const change of [
      { version: 2 },
      { canonicalRunId: parentId },
      { parentRunId: childId },
      { projectId: "foreign" },
      { agentId: "foreign" },
      { dispatchNonce: "stale" },
      { conversationId: "bad" },
      { outputMessageId: "bad" },
      { error: { code: 1, message: "bad" } },
      { error: { code: "CHILD_FAILED" } },
    ]
  ) {
    it(`rejects private binding ${JSON.stringify(change)}`, async () => {
      await assertRejects(
        () =>
          acceptWorkflowInheritedRunAdmission(
            privateResponse({ ...projection, ...change }),
            binding,
          ),
        Error,
        "binding mismatch",
      );
    });
  }
  const privateVariant = (
    body: string,
    init: { status?: number; drop?: string[] } = {},
  ) => {
    const headers = new Headers(privateResponse(projection).headers);
    for (const name of init.drop ?? []) headers.delete(name);
    return new Response(body, { status: init.status ?? 202, headers });
  };
  for (
    const [name, response] of [
      ["a failed status", () => privateVariant(JSON.stringify(projection), { status: 409 })],
      [
        "missing no-store",
        () => privateVariant(JSON.stringify(projection), { drop: ["Cache-Control"] }),
      ],
      [
        "missing terminal token",
        () =>
          privateVariant(JSON.stringify(projection), { drop: ["X-Veryfront-Run-Terminal-Token"] }),
      ],
      ["a malformed body", () => privateVariant("{not json")],
    ] as const
  ) {
    it(`rejects private response with ${name}`, async () => {
      await assertRejects(
        () => acceptWorkflowInheritedRunAdmission(response(), binding),
        Error,
        "binding mismatch",
      );
    });
  }
  it("admits a private non-terminal response through the direct admission path", async () => {
    const run = await acceptInheritedRunAdmission(privateResponse(projection), binding);
    assertEquals(run.canonicalRunId, childId);
    assertEquals(run.conversationId, conversationId);
  });
});

describe("workflow terminal admission result validation", () => {
  const binding = {
    projectId: "11111111-1111-4111-8111-111111111111",
    parentRunId: parentId,
    agentId: "coordinator",
    apiUrl: "https://api.example.test",
    fetch,
  };
  const row = {
    id: childId,
    project_id: "11111111-1111-4111-8111-111111111111",
    parent_run_id: parentId,
    target: { type: "agent", id: "coordinator" },
    status: "completed",
    output: null,
    conversation_id: conversationId,
    output_message_id: "44444444-4444-4444-8444-444444444444",
  };
  for (const status of ["completed", "failed", "cancelled"] as const) {
    it(`retains ${status} without authority`, async () => {
      const error = { code: "CHILD_FAILED", message: "Stored failure" };
      const result = await acceptWorkflowInheritedRunAdmission(
        json({ ...row, status, ...(status === "failed" ? { error } : {}) }, 202, {
          "Cache-Control": "no-store",
        }),
        binding,
      );
      assertEquals(result, {
        terminalReceipt: { status, output: null, ...(status === "failed" ? { error } : {}) },
      });
    });
  }
  for (
    const change of [
      { project_id: "foreign" },
      { parent_run_id: childId },
      { target: { type: "task", id: "coordinator" } },
      { target: { type: "agent", id: "foreign" } },
      { id: "bad" },
      { conversation_id: "bad" },
      { output_message_id: "bad" },
      { error: { code: 1, message: "bad" } },
    ]
  ) {
    it(`rejects terminal binding ${JSON.stringify(change)}`, async () => {
      await assertRejects(
        () =>
          acceptWorkflowInheritedRunAdmission(
            json({ ...row, ...change }, 202, { "Cache-Control": "no-store" }),
            binding,
          ),
        Error,
        "binding mismatch",
      );
    });
  }
  for (const status of ["pending", "running", "waiting"]) {
    it(`still requires authority for ${status}`, async () => {
      await assertRejects(
        () =>
          acceptWorkflowInheritedRunAdmission(
            json({ ...row, status }, 202, { "Cache-Control": "no-store" }),
            binding,
          ),
        Error,
        "authority is missing",
      );
    });
  }
});
