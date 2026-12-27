import "#veryfront/schemas/_test-setup.ts";
import {
  executeLocalChild,
  type LocalChildInvocation,
  type LocalChildResult,
  observeAdmittedAgentToolCalls,
  toolCallDeclaresAgent,
} from "#veryfront/agent/composition/local-child-execution.ts";
import { FakeTime } from "#std/testing/time";
import { createAgentKnowledgeTool } from "#veryfront/agent/runtime/knowledge-tools.ts";
import {
  getRemoteIntegrationToolDiscovery,
  runRemoteIntegrationToolForAgent,
  runWithRemoteIntegrationToolDiscoveryScope,
} from "#veryfront/integrations/remote-tools.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import type { AgentConfig, Message } from "#veryfront/agent/types.ts";
import { getActiveRuntimeRemoteToolSources } from "#veryfront/agent/runtime/remote-tool-source-context.ts";
import type { RemoteToolSource } from "#veryfront/tool";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { observeFetchRequestInit, withMockHostTransport } from "#veryfront/testing/mock-fetch.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import {
  createDelegatedChildRunScope,
  type DelegatedChildRunAuthority,
} from "./delegated-child-run.ts";

const API_URL = "https://api.example.test";
const INFERENCE_URL = "https://inference.example.test";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const PARENT_ID = "22222222-2222-4222-8222-222222222222";
const CHILD_ID = "33333333-3333-4333-8333-333333333333";
const CONVERSATION_ID = "44444444-4444-4444-8444-444444444444";
const OUTPUT_MESSAGE_ID = "55555555-5555-4555-8555-555555555555";
const CHILD_ANSWER = "The balance is 42.";
const encode = (value: unknown) => `test.${btoa(JSON.stringify(value))}.signature`;
const terminal = (runId: string, canonicalRunId: string, dispatchNonce: string) =>
  encode({
    tokenUse: "run_event_writer",
    writerPurpose: "current_run_terminal",
    runId,
    projectId: PROJECT_ID,
    canonicalRunId,
    dispatchNonce,
  });
const PARENT_TERMINAL = terminal("run_parent", PARENT_ID, "parent-generation");
const CHILD_TERMINAL = terminal("run_child", CHILD_ID, "child-generation");
const CHILD_ROW = {
  id: CHILD_ID,
  project_id: PROJECT_ID,
  parent_run_id: PARENT_ID,
  target: { type: "agent", id: "billing" },
  conversation_id: CONVERSATION_ID,
  output_message_id: OUTPUT_MESSAGE_ID,
};

type Recorded = { url: string; headers: Headers; body: Record<string, unknown> };

/** The child run the API admits; `withoutModelAccess` withholds its model credential. */
function admittedChild(options: { withoutModelAccess?: boolean } = {}): Response {
  return Response.json({ ...CHILD_ROW, status: "running" }, {
    status: 202,
    headers: {
      "Cache-Control": "no-store",
      "X-Veryfront-Run-Terminal-Token": CHILD_TERMINAL,
      "X-Veryfront-Run-Invocation-Token": "child-invocation",
      ...(options.withoutModelAccess ? {} : { "X-Veryfront-Inference-Token": "child-inference" }),
      "X-Veryfront-Run-Event-Token": "child-event",
      "X-Veryfront-Run-Renewal-Token": "child-renewal",
      "X-Veryfront-Run-Lease-Expires-At": new Date(Date.now() + 60_000).toISOString(),
      "X-Veryfront-Run-Event-Sequence": "0",
      "X-Veryfront-Run-External-Event-Sequence": "0",
    },
  });
}

const FINISHED = {
  status: "completed",
  output: { text: CHILD_ANSWER, toolCalls: [], status: "completed" },
};

/** A child run the API reports as already finished, with the result it stored. */
function finishedChild(row: Record<string, unknown>): Response {
  return Response.json({ ...CHILD_ROW, ...row }, {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
}

/**
 * The run API as a delegating run sees it. `conflicts` is how many admissions
 * it still answers as it does while the delegating tool call is not recorded.
 */
function runApi(options: { conflicts?: number; admit?: () => Response } = {}) {
  const requests: Recorded[] = [];
  let eventId = 0;
  let externalSequence = 0;
  const api = {
    requests,
    conflicts: options.conflicts ?? 0,
    admit: options.admit ?? admittedChild,
    admissions: () => requests.filter((request) => request.url === `${API_URL}/runs`),
    finalizations: () =>
      requests.filter((request) => request.url === `${API_URL}/runs/${CHILD_ID}/finalize`),
    send: ((input: URL | Request | string, init?: Parameters<typeof fetch>[1]) => {
      const observed = observeFetchRequestInit(init);
      const sent = input instanceof Request ? input : undefined;
      const request: Recorded = {
        url: sent?.url ?? String(input),
        headers: new Headers(observed.headers ?? sent?.headers),
        body: typeof observed.body === "string" ? JSON.parse(observed.body) : {},
      };
      requests.push(request);
      const path = request.url.slice(API_URL.length);
      if (path === "/runs" && api.conflicts > 0) {
        api.conflicts--;
        return Promise.resolve(Response.json({ status: 409 }, { status: 409 }));
      }
      if (path === "/runs") return Promise.resolve(api.admit());
      if (path === `/runs/${CHILD_ID}/events`) {
        const events = Array.isArray(request.body.events) ? request.body.events : [];
        eventId += events.length;
        // Only the externally visible lane advances the external sequence.
        if ("expected_previous_external_event_sequence" in request.body) {
          externalSequence += events.length;
        }
        return Promise.resolve(Response.json({
          run_id: CHILD_ID,
          latest_event_id: eventId,
          latest_external_event_sequence: externalSequence,
          appended_count: events.length,
        }));
      }
      if (path === `/runs/${CHILD_ID}/finalize`) {
        return Promise.resolve(Response.json({ id: CHILD_ID, status: request.body.status }));
      }
      return Promise.resolve(Response.json({ error: `unexpected ${path}` }, { status: 500 }));
    }) as typeof fetch,
  };
  return api;
}

function authority(
  send: typeof fetch,
  overrides: Partial<DelegatedChildRunAuthority> = {},
): DelegatedChildRunAuthority {
  return {
    apiUrl: API_URL,
    inferenceApiUrl: INFERENCE_URL,
    projectId: PROJECT_ID,
    parentRunId: PARENT_ID,
    authToken: "parent-invocation",
    terminalToken: PARENT_TERMINAL,
    fetch: send,
    ...overrides,
  };
}

const DELEGATE_CALL = {
  toolCallId: "delegate-1",
  toolName: "agent_billing",
  args: { input: "What is the balance?" } as Record<string, unknown>,
};

/** The delegating run's model turn made this tool call. */
function modelCalls(call: typeof DELEGATE_CALL = DELEGATE_CALL): Promise<void> {
  return observeAdmittedAgentToolCalls(
    {
      id: "assistant-turn-1",
      role: "assistant",
      parts: [{ type: "tool-call", ...call }],
    } as unknown as Message,
  );
}

/** The delegated agent itself; it records how often and under which run it executed. */
function delegatedAgent(
  answer: () => Promise<LocalChildResult> = () =>
    Promise.resolve({ text: CHILD_ANSWER, toolCalls: 0, status: "completed" }),
) {
  const runs: Array<Parameters<LocalChildInvocation["execute"]>[0]> = [];
  const execute: LocalChildInvocation["execute"] = (control) => {
    runs.push(control);
    return answer();
  };
  return { runs, execute };
}

/** The delegate tool executes: it hands the delegated agent to the run's scope. */
function delegate(
  execute: LocalChildInvocation["execute"],
  overrides: Partial<LocalChildInvocation> = {},
): Promise<LocalChildResult> {
  return executeLocalChild({
    agentId: "billing",
    input: "What is the balance?",
    toolName: DELEGATE_CALL.toolName,
    toolInput: DELEGATE_CALL.args,
    context: { toolCallId: DELEGATE_CALL.toolCallId },
    execute,
    ...overrides,
  });
}

/** Why a delegate call was refused. */
async function refusal(outcome: Promise<unknown>): Promise<string> {
  try {
    await outcome;
  } catch (error) {
    const detail = error && typeof error === "object" && "detail" in error ? error.detail : "";
    return `${error instanceof Error ? error.message : String(error)} ${String(detail)}`;
  }
  throw new Error("the delegate call was not refused");
}

describe("delegated child run scope", () => {
  it("uses the current child credential for inherited tool and request contexts", async () => {
    using time = new FakeTime();
    const api = runApi({
      admit: () => {
        const response = admittedChild();
        response.headers.set("X-Veryfront-Run-Helper-Token", "child-helper");
        return response;
      },
    });
    let retained: RemoteToolSource | undefined;
    const writes: number[] = [];
    let generation = 0;
    const send: typeof fetch = (input, init) => {
      if (String(input) === `${API_URL}/projects/${PROJECT_ID}/mcp`) {
        const { body, headers } = observeFetchRequestInit(init);
        const rpc = JSON.parse(String(body));
        const sent = new Headers(headers);
        const expected = generation ? `child-invocation-${generation}` : "child-invocation";
        assert(sent.get("authorization") === `Bearer ${expected}`);
        if (rpc.method === "tools/call") {
          assertEquals(rpc.params.name, "create_file");
          assertEquals(rpc.params.arguments.project_reference, PROJECT_ID);
          assert(sent.get("X-Veryfront-Run-Event-Token") === "child-event");
          writes.push(generation);
          return Promise.resolve(Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { content: [] },
          }));
        }
        assertEquals(rpc.method, "tools/list");
        return Promise.resolve(Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [{
              name: "create_file",
              description: "Create a file",
              inputSchema: {
                type: "object",
                properties: { project_reference: { type: "string" } },
              },
            }],
          },
        }));
      }
      if (!String(input).endsWith("/heartbeats")) return api.send(input, init);
      generation++;
      return Promise.resolve(Response.json({
        run_id: CHILD_ID,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      }, {
        headers: {
          "Cache-Control": "no-store",
          "X-Veryfront-Run-Credential-Rotation": "v2",
          "X-Veryfront-Run-Terminal-Token": CHILD_TERMINAL,
          "X-Veryfront-Run-Invocation-Token": `child-invocation-${generation}`,
          "X-Veryfront-Inference-Token": "child-inference",
          "X-Veryfront-Run-Event-Token": "child-event",
          "X-Veryfront-Run-Renewal-Token": "child-renewal",
          ...(generation === 1 ? { "X-Veryfront-Run-Helper-Token": "renewed-helper" } : {}),
        },
      }));
    };
    const scope = createDelegatedChildRunScope(authority(send), new AbortController().signal);
    const context = { projectSlug: "sample", authToken: "parent-invocation" };
    const knowledge = createAgentKnowledgeTool({ id: "billing", knowledge: true } as AgentConfig)!;
    const credentials = new Map([
      ["Bearer child-helper", "initial helper"],
      ["Bearer renewed-helper", "renewed helper"],
      ["Bearer child-invocation-2", "child fallback"],
      ["Bearer unrelated", "explicit"],
      ["Bearer parent-invocation", "parent"],
    ]);
    const calls: Array<[string, string]> = [];
    const lookup = async () => {
      retained = getActiveRuntimeRemoteToolSources()?.[0];
      assert(retained);
      await retained.executeTool("veryfront__create_file", { project_reference: "other" }, {
        projectId: PROJECT_ID,
        runId: "run_child",
      });
      await getRemoteIntegrationToolDiscovery();
      // Exercise both dispatches even when their resolved credentials match.
      await runWithRemoteIntegrationToolDiscoveryScope(() =>
        getRemoteIntegrationToolDiscovery(context)
      );
      await runRemoteIntegrationToolForAgent("github__list_repos", {}, context);
      await knowledge.execute({ query: "balance" }, context);
    };
    const agent = delegatedAgent(async () => {
      await lookup();
      for (const expectedGeneration of [1, 2]) {
        await time.tickAsync(20_000);
        // The timer starts the heartbeat. Drain its JSON and lease update before dispatch.
        await time.runMicrotasks();
        assertEquals(generation, expectedGeneration);
        await lookup();
      }
      await getRemoteIntegrationToolDiscovery({ ...context, authToken: "unrelated" });
      return { text: CHILD_ANSWER, toolCalls: 0, status: "completed" };
    });

    await withMockHostTransport(
      (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const credential = credentials.get(request.headers.get("authorization") ?? "") ?? "unknown";
        calls.push([url.origin + url.pathname, credential]);
        if (url.pathname.endsWith("/run")) {
          return Promise.resolve(Response.json({ structuredContent: { ok: true } }));
        }
        return Promise.resolve(Response.json(
          url.pathname.endsWith("/files")
            ? { data: [], page_info: { self: null, first: null, next: null, prev: null } }
            : { tools: [] },
        ));
      },
      () =>
        runWithRequestContext(
          { projectSlug: "sample", token: "parent-invocation" },
          () =>
            scope.run(async () => {
              await modelCalls();
              await delegate(agent.execute);
            }),
        ),
    );

    assertEquals(generation, 2);
    assertEquals(writes, [0, 1, 2]);
    assert(retained);
    await assertRejects(() => retained!.listTools(), Error, "Delegated agent run has ended");
    assertEquals(
      calls.slice(0, 12),
      ["initial helper", "renewed helper", "child fallback"].flatMap((credential) => [
        [`${API_URL}/integration-tools`, credential],
        [`${API_URL}/integration-tools`, credential],
        [`${API_URL}/integration-tools/github__list_repos/run`, credential],
        [`${API_URL}/projects/sample/files`, credential],
      ]),
    );
    assertEquals(calls.slice(12).map(([, auth]) => auth), ["explicit"]);
  });

  it("admits a delegate call as a child of the delegating run and runs the agent as that child", async () => {
    const api = runApi();
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const result = await scope.run(async () => {
      await modelCalls();
      return await delegate(agent.execute);
    });

    assertEquals(result, { text: CHILD_ANSWER, toolCalls: 0, status: "completed" });
    assertEquals(api.admissions().length, 1);
    const admission = api.admissions()[0]!;
    assertEquals(admission.headers.get("Authorization"), "Bearer parent-invocation");
    assertEquals(
      admission.headers.get("Accept"),
      "application/vnd.veryfront.inherited-run+json",
    );
    assertEquals(admission.headers.get("X-Veryfront-Run-Execution-Mode"), "inherited");
    assertEquals(admission.headers.get("X-Veryfront-Run-Terminal-Token"), PARENT_TERMINAL);
    assertEquals(
      admission.headers.get("Idempotency-Key"),
      `inherited:${await computeHash(`${PARENT_ID}:${DELEGATE_CALL.toolCallId}`)}`,
    );
    assertEquals(admission.body, {
      project_id: PROJECT_ID,
      target: { type: "agent", id: "billing" },
      parent_run_id: PARENT_ID,
      tool_call_id: DELEGATE_CALL.toolCallId,
      input: { text: "What is the balance?" },
    });

    assertEquals(agent.runs.length, 1);
    assertEquals(agent.runs[0]?.runId, "run_child", "the agent must execute as the child run");
    assertEquals(typeof agent.runs[0]?.resolveModelRuntime, "function");
    assertEquals(typeof agent.runs[0]?.onEvent, "function");
    assert(agent.runs[0]?.signal instanceof AbortSignal);

    assertEquals(api.finalizations().length, 1);
    assertEquals(api.finalizations()[0]!.headers.get("Authorization"), "Bearer child-invocation");
    assertEquals(api.finalizations()[0]!.body.status, "completed");
    assertEquals(
      api.requests.map((request) => new URL(request.url).origin),
      api.requests.map(() => API_URL),
      "every child run request must use the run API origin",
    );
  });

  it("refuses a delegate call when the run has no binding for child runs", async () => {
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(undefined, new AbortController().signal);

    const reason = await scope.run(async () => {
      await modelCalls();
      return await refusal(delegate(agent.execute));
    });

    assertStringIncludes(reason, "This run cannot start a delegated agent run");
    assertEquals(agent.runs.length, 0, "the delegated agent must not run inside the run");
  });

  for (
    const [name, call, invocation] of [
      ["the model made no such tool call", undefined, {}],
      ["the tool call has no id", DELEGATE_CALL, { context: {} }],
      ["another tool call id is used", DELEGATE_CALL, { context: { toolCallId: "delegate-2" } }],
      ["the tool name differs from the model's call", DELEGATE_CALL, {
        toolName: "agent_ledger",
      }],
      ["the agent differs from the one the tool name declares", DELEGATE_CALL, {
        agentId: "ledger",
      }],
      ["the agent differs from the one the tool input declares", {
        ...DELEGATE_CALL,
        toolName: "invoke_agent",
        args: { agent_id: "ledger", input: "What is the balance?" },
      }, { toolName: "invoke_agent" }],
      ["the tool name is neither the agent's id nor its scoped name", {
        ...DELEGATE_CALL,
        toolName: "lookup_balance",
      }, { toolName: "lookup_balance" }],
    ] as const
  ) {
    it(`refuses a delegate call when ${name}`, async () => {
      const api = runApi();
      const agent = delegatedAgent();
      const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

      const reason = await scope.run(async () => {
        if (call) await modelCalls(call);
        return await refusal(delegate(agent.execute, invocation));
      });

      assertStringIncludes(reason, "Delegated agent has no matching tool call");
      assertEquals(api.requests.length, 0, "no child run may be requested");
      assertEquals(agent.runs.length, 0);
    });
  }

  it("refuses an unmatched delegate call before anything is sent, also on the default transport", async () => {
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(
      authority(fetch, { fetch: undefined }),
      new AbortController().signal,
    );

    const reason = await scope.run(() => refusal(delegate(agent.execute)));

    assertStringIncludes(reason, "Delegated agent has no matching tool call");
    assertEquals(agent.runs.length, 0);
  });

  it("admits the agent a tool call names in its input", async () => {
    const api = runApi();
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const result = await scope.run(async () => {
      await modelCalls({
        ...DELEGATE_CALL,
        toolName: "invoke_agent",
        args: { agent_id: " billing ", input: "What is the balance?" },
      });
      return await delegate(agent.execute, { toolName: "invoke_agent" });
    });

    assertEquals(result.text, CHILD_ANSWER);
    assertEquals(api.admissions().map((request) => request.body.target), [
      { type: "agent", id: "billing" },
    ]);
  });

  it("admits the agent a tool call names by the tool's own name", async () => {
    const api = runApi();
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const result = await scope.run(async () => {
      await modelCalls({ ...DELEGATE_CALL, toolName: "billing" });
      return await delegate(agent.execute, { toolName: "billing" });
    });

    assertEquals(result.text, CHILD_ANSWER);
    assertEquals(api.admissions().map((request) => request.body.target), [
      { type: "agent", id: "billing" },
    ]);
    assertEquals(agent.runs.length, 1);
  });

  it("admits an agent whose own id starts with agent_ under that exact tool name", async () => {
    const api = runApi({
      admit: () => finishedChild({ target: { type: "agent", id: "agent_billing" }, ...FINISHED }),
    });
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const result = await scope.run(async () => {
      await modelCalls({ ...DELEGATE_CALL, toolName: "agent_billing" });
      return await delegate(delegatedAgent().execute, {
        agentId: "agent_billing",
        toolName: "agent_billing",
      });
    });

    assertEquals(result.text, CHILD_ANSWER);
    assertEquals(api.admissions().map((request) => request.body.target), [
      { type: "agent", id: "agent_billing" },
    ]);
  });

  for (
    const [name, input, agentId, declares] of [
      ["billing", { input: "x" }, "billing", true],
      ["agent_billing", { input: "x" }, "billing", true],
      ["agent_billing", { input: "x" }, "agent_billing", true],
      ["agent_agent_billing", { input: "x" }, "agent_billing", true],
      ["billing", { input: "x" }, "agent_billing", false],
      ["lookup_balance", { input: "x" }, "billing", false],
      ["invoke_agent", { agent_id: " billing " }, "billing", true],
      ["billing", { agent_id: "ledger" }, "billing", false],
      ["billing", "billing", "billing", true],
      ["", undefined, "billing", false],
    ] as const
  ) {
    it(
      `tool ${JSON.stringify(name)} with input ${JSON.stringify(input)} ${
        declares ? "declares" : "does not declare"
      } agent ${agentId}`,
      () => {
        assertEquals(toolCallDeclaresAgent(name, input, agentId), declares);
      },
    );
  }

  it("repeats a conflicting admission under the same idempotency key until it is admitted", async () => {
    const api = runApi({ conflicts: 2 });
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const result = await scope.run(async () => {
      await modelCalls();
      return await delegate(agent.execute);
    });

    assertEquals(result.text, CHILD_ANSWER);
    assertEquals(api.admissions().length, 3);
    assertEquals(
      new Set(api.admissions().map((request) => request.headers.get("Idempotency-Key"))).size,
      1,
      "every attempt must name the same child run",
    );
    assertEquals(agent.runs.length, 1);
    assertEquals(api.finalizations().length, 1);
  });

  it("refuses a delegate call that still conflicts when the wait ends, and lets it be retried", async () => {
    const api = runApi({ conflicts: Number.POSITIVE_INFINITY });
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(
      authority(api.send, { toolStartWaitMs: 80 }),
      new AbortController().signal,
    );

    await scope.run(async () => {
      await modelCalls();
      const reason = await refusal(delegate(agent.execute));

      assertStringIncludes(reason, "409");
      const refused = api.admissions().length;
      assert(refused > 1, "the admission must be repeated while the wait lasts");
      assertEquals(agent.runs.length, 0, "a refused call must not run the delegated agent");
      assertEquals(api.requests.length, refused, "a refused call has no child run to write to");

      // The tool call is recorded by now, so the same call is admitted.
      api.conflicts = 0;
      const result = await delegate(agent.execute);

      assertEquals(result.text, CHILD_ANSWER);
      assertEquals(api.admissions().length, refused + 1);
      assertEquals(
        new Set(api.admissions().map((request) => request.headers.get("Idempotency-Key"))).size,
        1,
        "the retried call must name the same child run",
      );
      assertEquals(agent.runs.length, 1);
    });
  });

  it("refuses at once when the wait is over before the first conflict", async () => {
    const api = runApi({ conflicts: Number.POSITIVE_INFINITY });
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(
      authority(api.send, { toolStartWaitMs: 0 }),
      new AbortController().signal,
    );

    const reason = await scope.run(async () => {
      await modelCalls();
      return await refusal(delegate(agent.execute));
    });

    assertStringIncludes(reason, "409");
    assertEquals(api.admissions().length, 1);
    assertEquals(agent.runs.length, 0);
  });

  it("runs an admitted child once when its tool call executes again", async () => {
    const api = runApi();
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const results = await scope.run(async () => {
      await modelCalls();
      const concurrent = await Promise.all([delegate(agent.execute), delegate(agent.execute)]);
      return [...concurrent, await delegate(agent.execute)];
    });

    assertEquals(results.map((result) => result.text), [CHILD_ANSWER, CHILD_ANSWER, CHILD_ANSWER]);
    assertEquals(api.admissions().length, 1);
    assertEquals(agent.runs.length, 1);
    assertEquals(api.finalizations().length, 1);
  });

  for (const ending of ["the scope closes", "the run is aborted"] as const) {
    it(`stops waiting to admit a child run when ${ending}, and refuses later calls`, async () => {
      const api = runApi({ conflicts: Number.POSITIVE_INFINITY });
      const agent = delegatedAgent();
      const run = new AbortController();
      const firstAttempt = Promise.withResolvers<void>();
      const scope = createDelegatedChildRunScope(
        authority(
          ((input, init) => {
            firstAttempt.resolve();
            return api.send(input, init);
          }) as typeof fetch,
          { toolStartWaitMs: 5_000 },
        ),
        run.signal,
      );

      await scope.run(async () => {
        await modelCalls();
        const waiting = refusal(delegate(agent.execute));
        await firstAttempt.promise;
        if (ending === "the run is aborted") run.abort(new Error("run stopped"));
        else scope.close();
        const attemptsAtEnd = api.admissions().length;

        await waiting;
        const later = await refusal(delegate(agent.execute));

        assertStringIncludes(
          later,
          ending === "the run is aborted"
            ? "run stopped"
            : "Local child execution authority has ended",
        );
        assertEquals(
          api.admissions().length,
          attemptsAtEnd,
          "no admission may be sent after the run ended",
        );
      });

      assertEquals(agent.runs.length, 0);
    });
  }

  it("does not wait at all when the run was aborted while the admission was in flight", async () => {
    const api = runApi({ conflicts: Number.POSITIVE_INFINITY });
    const agent = delegatedAgent();
    const run = new AbortController();
    const scope = createDelegatedChildRunScope(
      authority(
        ((input, init) => {
          run.abort(new Error("run stopped"));
          return api.send(input, init);
        }) as typeof fetch,
        { toolStartWaitMs: 5_000 },
      ),
      run.signal,
    );

    const reason = await scope.run(async () => {
      await modelCalls();
      return await refusal(delegate(agent.execute));
    });

    assertStringIncludes(reason, "run stopped");
    assertEquals(api.admissions().length, 1);
    assertEquals(agent.runs.length, 0);
  });

  it("refuses a delegate call made after the scope closed", async () => {
    const api = runApi();
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const reason = await scope.run(async () => {
      await modelCalls();
      scope.close();
      return await refusal(delegate(agent.execute));
    });

    assertStringIncludes(reason, "Local child execution authority has ended");
    assertEquals(api.requests.length, 0);
    assertEquals(agent.runs.length, 0);
  });

  it("fails the delegate call and the child run when the delegated agent ends in an error", async () => {
    const api = runApi();
    const agent = delegatedAgent(() =>
      Promise.resolve({ text: "The ledger is unavailable.", toolCalls: 0, status: "error" })
    );
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    await scope.run(async () => {
      await modelCalls();
      await refusal(delegate(agent.execute));
      // The child was admitted, so the same tool call cannot start it again.
      await refusal(delegate(agent.execute));
    });

    assertEquals(agent.runs.length, 1);
    assertEquals(api.admissions().length, 1);
    assertEquals(api.finalizations().map((request) => request.body.status), ["failed"]);
  });

  it("fails the delegate call with the delegated agent's failure when it throws", async () => {
    const api = runApi();
    const agent = delegatedAgent(() => Promise.reject(new Error("ledger connection lost")));
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const reason = await scope.run(async () => {
      await modelCalls();
      return await refusal(delegate(agent.execute));
    });

    assertStringIncludes(reason, "ledger connection lost");
    assertEquals(agent.runs.length, 1);
    assertEquals(api.finalizations().map((request) => request.body.status), ["failed"]);
  });

  it("refuses to run the delegated agent in a child run without model access of its own", async () => {
    const api = runApi({ admit: () => admittedChild({ withoutModelAccess: true }) });
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const reason = await scope.run(async () => {
      await modelCalls();
      return await refusal(delegate(agent.execute));
    });

    assertStringIncludes(reason, "inference authority is required");
    assertEquals(agent.runs.length, 0, "the agent must not run on the delegating run's access");
    assertEquals(api.finalizations().map((request) => request.body.status), ["failed"]);
  });

  it("returns the stored result of a child run that already finished, without running the agent again", async () => {
    const api = runApi({
      admit: () =>
        finishedChild({
          status: "completed",
          output: { text: CHILD_ANSWER, toolCalls: [{}, {}], status: "completed" },
        }),
    });
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const result = await scope.run(async () => {
      await modelCalls();
      return await delegate(agent.execute);
    });

    assertEquals(result, { text: CHILD_ANSWER, toolCalls: 2, status: "completed" });
    assertEquals(agent.runs.length, 0);
    assertEquals(
      api.requests.length,
      1,
      "a finished child run is neither written to nor finalized",
    );
  });

  it("returns the stored text and data of a finished child run in the canonical format", async () => {
    const api = runApi({
      admit: () =>
        new Response(
          JSON.stringify({
            version: 1,
            canonicalRunId: CHILD_ID,
            parentRunId: PARENT_ID,
            projectId: PROJECT_ID,
            agentId: "billing",
            dispatchNonce: "child-generation",
            conversationId: CONVERSATION_ID,
            outputMessageId: OUTPUT_MESSAGE_ID,
            status: "completed",
            output: { text: CHILD_ANSWER, data: { balance: 42 } },
            outputFormat: "text-data-v1",
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/vnd.veryfront.inherited-run+json",
              "Cache-Control": "no-store",
              "X-Veryfront-Run-Terminal-Token": CHILD_TERMINAL,
            },
          },
        ),
    });
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const result = await scope.run(async () => {
      await modelCalls();
      return await delegate(agent.execute);
    });

    assertEquals(result, {
      text: CHILD_ANSWER,
      data: { balance: 42 },
      object: { balance: 42 },
      status: "completed",
    });
    assertEquals(agent.runs.length, 0);
  });

  it("fails the delegate call with the stored failure of a child run that already failed", async () => {
    const api = runApi({
      admit: () =>
        finishedChild({
          status: "failed",
          output: null,
          error: { code: "AGENT_FAILED", message: "The ledger was offline." },
        }),
    });
    const agent = delegatedAgent();
    const scope = createDelegatedChildRunScope(authority(api.send), new AbortController().signal);

    const reason = await scope.run(async () => {
      await modelCalls();
      return await refusal(delegate(agent.execute));
    });

    assertStringIncludes(reason, "The ledger was offline.");
    assertEquals(agent.runs.length, 0);
  });
});
