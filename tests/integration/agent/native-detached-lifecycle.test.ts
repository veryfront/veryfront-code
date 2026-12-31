import { __installOutboundFetchTransportForTests } from "#veryfront/security/http/outbound-fetch.ts";
import "#veryfront/schemas/_test-setup.ts";
import { agent } from "#veryfront/agent";
import { tool } from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";
import {
  bindProjectEventWriter,
  createProjectEventWriter,
} from "#veryfront/internal-agents/project-event-writer.ts";
import { createRuntimeAgentStreamResponse } from "#veryfront/internal-agents/run-stream.ts";
import { AgentRunSessionManager } from "#veryfront/internal-agents/session-manager.ts";
import {
  createNativeTextAccumulator,
  recoverNativeText,
} from "#veryfront/internal-agents/native-recovery-text.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  bindDetachedExecutionCancellation,
  bindDetachedExecutionPause,
  observeDetachedExecutionEvent,
  parseDetachedExecution,
  restoreDetachedExecutionText,
  startDetachedProjectAgent,
} from "#veryfront/internal-agents/detached-execution.ts";
import { getRuntimeRunAgentInputSchema } from "#veryfront/internal-agents/schema.ts";

const projectId = "10000000-1000-4000-8000-100000000005";
const canonicalRunId = "10000000-1000-4000-8000-100000000007";
async function fixture() {
  const runId = `run_${crypto.randomUUID()}`;
  const invocation = { run: { runId, project: { projectId } } };
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(invocation))),
  );
  const execution = {
    receipt: {
      type: "AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED",
      version: 2,
      state: "intent_recorded",
      runId,
      projectId,
      leaseOwner: `agent-run-detached:${crypto.randomUUID()}`,
      dispatchAttemptId: crypto.randomUUID(),
      transportRecoveryAttempt: 0,
      requestHash: btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_")
        .replaceAll("=", ""),
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    renewalToken: "test-renewal-credential",
    completionToken: "test-compatibility-completion-credential",
    expiresAtSeconds: Math.floor(Date.now() / 1000) + 300,
    latestExternalEventSequence: 0,
    hasPriorAcceptedExecution: false,
  };
  const rawBody = JSON.stringify({ ...invocation, detachedExecution: execution });
  return {
    rawBody,
    runId,
    execution,
    runtimeInput: getRuntimeRunAgentInputSchema().parse({
      agentId: "writer",
      runId,
      threadId: crypto.randomUUID(),
      messages: [],
      tools: [],
      context: [],
    }),
  };
}

function recoveredEvents() {
  const messageId = "assistant";
  const row = (
    type: string,
    contentId: string,
    sequence: number,
    extra: Record<string, string> = {},
  ) => ({
    eventType: type,
    externalSequence: sequence,
    payload: { type, messageId, contentId, ...extra },
  });
  return [
    row("MESSAGES_SNAPSHOT", "old", 1, { delta: "Older conversation" }),
    row("TEXT_MESSAGE_START", "a", 2, { role: "assistant" }),
    row("TEXT_MESSAGE_CONTENT", "a", 3, { delta: "Be" }),
    row("TEXT_MESSAGE_CONTENT", "a", 4, { delta: "fore" }),
    row("TEXT_MESSAGE_END", "a", 5),
    row("REASONING_MESSAGE_CONTENT", "private", 6, { delta: "private" }),
    row("TEXT_MESSAGE_START", "b", 7, { role: "assistant" }),
    row("TEXT_MESSAGE_CONTENT", "b", 8, { delta: "restart." }),
    row("TEXT_MESSAGE_END", "b", 9),
  ];
}

it("completed native continuation emits no new text while legacy recovery keeps its replay", async () => {
  const { AgentRuntime } = await import("#veryfront/agent/runtime/index.ts");
  const model = scriptedModel([{ text: "Done" }], { only: "stream" });
  let checkpoint:
    | import("#veryfront/agent/runtime/index.ts").AgentRuntimeRecoveryBoundary
    | undefined;
  const config = {
    model: "veryfront-cloud/openai/gpt-5.4",
    system: "Synthetic",
    skills: false as const,
  };
  const first = new AgentRuntime("completed-replay", config, {
    resolveModelRuntime: () => model,
    persistRecoveryBoundary: (boundary) => {
      checkpoint = boundary;
      return Promise.resolve();
    },
  });
  await new Response(
    await first.stream([{ id: "user", role: "user", parts: [{ type: "text", text: "Finish" }] }]),
  ).text();
  assertEquals(checkpoint?.runtimeContinuation?.completed, true);
  for (const acknowledged of [false, true]) {
    const recovered = new AgentRuntime("completed-replay", config, {
      resolveModelRuntime: () => model,
      recoveryContinuation: checkpoint!.runtimeContinuation,
      recoveryTextAlreadyAcknowledged: acknowledged,
    });
    const stream = await new Response(await recovered.stream(checkpoint!.messages)).text();
    const { parseSseJsonEvents } = await import("#veryfront/internal-agents/ag-ui-sse.ts");
    const deltas = parseSseJsonEvents(stream).events.filter((event) => event.type === "text-delta");
    assertEquals(deltas.map((event) => event.delta), acknowledged ? [] : ["Done"]);
  }
  assertEquals(model.callCount, 1);
});

it("completed checkpoint replay does not extend native text", () => {
  const state = createNativeTextAccumulator("Before\n\nrestart.", true);
  for (const row of recoveredEvents()) state.observe(row);
  assertEquals(state.checkpoint(), "Before\n\nrestart.");
});

it("finalizes a completed native checkpoint without appending its runtime replay", async () => {
  const f = await fixture();
  const execution = await parseDetachedExecution({ rawBody: f.rawBody, runId: f.runId, projectId });
  let finalBody: unknown;
  let cleaned!: () => void;
  const done = new Promise<void>((resolve) => {
    cleaned = resolve;
  });
  const restore = __installOutboundFetchTransportForTests({
    fetch: async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "GET") return Response.json({ after_event_id: 3 });
      if (new URL(request.url).pathname.endsWith("/finalize")) {
        finalBody = await request.json();
        return Response.json({ id: canonicalRunId, status: "completed" });
      }
      return Response.json({
        run_id: canonicalRunId,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    },
    resolveHost: () => Promise.resolve(["127.0.0.1"]),
  }, { allowedResolvedAddresses: ["127.0.0.1"] });
  try {
    const response = await startDetachedProjectAgent({
      execution,
      runtimeInput: f.runtimeInput,
      apiUrl: "http://runtime-api.test",
      canonicalRunId,
      projectId,
      authToken: "test-invocation-credential",
      terminalToken: "test-terminal-credential",
      createResponse: () => {
        restoreDetachedExecutionText(f.runtimeInput, "Done", true);
        observeDetachedExecutionEvent(f.runtimeInput, "TextMessageStart", { messageId: "replay" });
        observeDetachedExecutionEvent(f.runtimeInput, "TextMessageContent", {
          messageId: "replay",
          delta: "Done",
        });
        observeDetachedExecutionEvent(f.runtimeInput, "TextMessageEnd", { messageId: "replay" });
        observeDetachedExecutionEvent(f.runtimeInput, "RunFinished", {});
        return Promise.resolve(new Response(""));
      },
      cleanup: () => {
        cleaned();
        return Promise.resolve();
      },
    });
    assertEquals(response.status, 202);
    await done;
    assertEquals(finalBody, { status: "completed", final_text: "Done" });
  } finally {
    restore();
  }
});

it("retains assistant blocks and refuses incomplete or foreign text spans", () => {
  const rows = recoveredEvents();
  assertEquals(recoverNativeText(rows), "Before\n\nrestart.");
  assertThrows(() => recoverNativeText(rows.slice(2)));
  assertThrows(() => recoverNativeText(rows.slice(0, -1)));
  assertThrows(() =>
    recoverNativeText([
      { ...rows[1]!, payload: { ...rows[1]!.payload, role: "user" } },
      ...rows.slice(2),
    ])
  );
  assertThrows(() =>
    recoverNativeText([{ ...rows[1]!, externalSequence: null }, ...rows.slice(2)])
  );
});

describe("native detached lifecycle over real HTTP", () => {
  it("rejects changed signed invocation and unsupported recovery before callbacks", async () => {
    const f = await fixture();
    await parseDetachedExecution({ rawBody: f.rawBody, runId: f.runId, projectId });
    const changed = JSON.parse(f.rawBody);
    changed.run.project.projectId = crypto.randomUUID();
    await assertRejects(() =>
      parseDetachedExecution({ rawBody: JSON.stringify(changed), runId: f.runId, projectId })
    );
    for (
      const modification of [
        { hasPriorAcceptedExecution: true },
        { latestExternalEventSequence: 1 },
        { receipt: { ...f.execution.receipt, transportRecoveryAttempt: 1 } },
      ]
    ) {
      const body = JSON.parse(f.rawBody);
      Object.assign(body.detachedExecution, modification);
      await assertRejects(() =>
        parseDetachedExecution({ rawBody: JSON.stringify(body), runId: f.runId, projectId })
      );
    }
  });

  it("accepts once, keeps execution after HTTP acknowledgement, and finalizes with actual runtime outcome", async () => {
    const f = await fixture();
    const execution = await parseDetachedExecution({
      rawBody: f.rawBody,
      runId: f.runId,
      projectId,
    });
    const requests: Array<
      {
        path: string;
        authorization: string | null;
        terminal: string | null;
        acceptance: string | null;
        body: unknown;
      }
    > = [];
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let cleaned!: () => void;
    const cleanupDone = new Promise<void>((resolve) => {
      cleaned = resolve;
    });
    let starts = 0, cancellations = 0, cleanups = 0, finalizations = 0;
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        if (request.method === "GET") return Response.json({ after_event_id: 3 });
        const path = new URL(request.url).pathname;
        requests.push({
          path,
          authorization: request.headers.get("authorization"),
          terminal: request.headers.get("X-Veryfront-Run-Terminal-Token"),
          acceptance: request.headers.get("X-Veryfront-Run-Dispatch-Acceptance"),
          body: await request.json(),
        });
        if (path.endsWith("/finalize") && ++finalizations === 1) {
          return new Response(null, { status: 503 });
        }
        return Response.json(
          path.endsWith("/heartbeats")
            ? { run_id: canonicalRunId, expires_at: new Date(Date.now() + 60_000).toISOString() }
            : { id: canonicalRunId, status: "completed" },
        );
      },
    );
    const input = {
      execution,
      runtimeInput: f.runtimeInput,
      apiUrl: `http://runtime-api.test:${server.addr.port}`,
      canonicalRunId,
      projectId,
      authToken: "test-invocation-credential",
      terminalToken: "test-terminal-credential",
      createResponse: async () => {
        starts++;
        bindDetachedExecutionCancellation(f.runtimeInput, () => {
          cancellations++;
        });
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              await finished;
              restoreDetachedExecutionText(f.runtimeInput, recoverNativeText(recoveredEvents()));
              const observe = (event: string, messageId: string, delta?: string) =>
                observeDetachedExecutionEvent(f.runtimeInput, event, { messageId, delta });
              observe("TextMessageStart", "a");
              observe("TextMessageContent", "a", "Check");
              observe("TextMessageContent", "a", "ing.");
              observe("TextMessageEnd", "a");
              observe("ToolCallStart", "a");
              observe("TextMessageStart", "a");
              observe("TextMessageContent", "a", "");
              observe("TextMessageContent", "a", "Done.");
              observe("TextMessageContent", "b", "Actual result");
              observe("TextMessageEnd", "b");
              observeDetachedExecutionEvent(f.runtimeInput, "RunFinished", { result: null });
              controller.close();
            },
          }),
        );
      },
      cleanup: async () => {
        cleanups++;
        cleaned();
      },
    };
    const restore = __installOutboundFetchTransportForTests({
      fetch,
      pinnedFetch: (url, _addresses, init) => {
        const target = new URL(url);
        target.hostname = "127.0.0.1";
        return fetch(target, init);
      },
      resolveHost: () => Promise.resolve(["127.0.0.1"]),
    }, { allowedResolvedAddresses: ["127.0.0.1"] });
    try {
      const [first, duplicate] = await Promise.all([
        startDetachedProjectAgent(input),
        startDetachedProjectAgent(input),
      ]);
      assertEquals(first.status, 202);
      assertEquals(await first.json(), await duplicate.json());
      let duplicateCleanups = 0;
      const freshDuplicate = await startDetachedProjectAgent({
        ...input,
        runtimeInput: { ...f.runtimeInput },
        cleanup: async () => {
          duplicateCleanups++;
        },
      });
      assertEquals(freshDuplicate.status, 202);
      await freshDuplicate.text();
      assertEquals(duplicateCleanups, 1);
      assertEquals(starts, 1);
      assertEquals(cleanups, 0);
      assertEquals(requests.length, 1);
      assertEquals(requests[0]?.acceptance, "true");
      assertEquals(requests[0]?.authorization, "Bearer test-renewal-credential");
      assertEquals(requests[0]?.body, { lease_duration_seconds: 60 });
      finish();
      await cleanupDone;
      assertEquals(cleanups, 1);
      assertEquals(finalizations, 2);
      assertEquals(cancellations, 0);
      assertEquals(requests[1]?.path, `/runs/${canonicalRunId}/finalize`);
      assertEquals(requests[1]?.authorization, "Bearer test-invocation-credential");
      assertEquals(requests[1]?.terminal, "test-terminal-credential");
      assertEquals(requests[1]?.body, {
        status: "completed",
        final_text: "Before\n\nrestart.\n\nChecking.\n\nDone.\n\nActual result",
        output: null,
      });
    } finally {
      finish();
      await server.shutdown();
      restore();
    }
  });

  it("keeps an acknowledged pause nonterminal after the native response ends", async () => {
    const f = await fixture();
    const execution = await parseDetachedExecution({
      rawBody: f.rawBody,
      runId: f.runId,
      projectId,
    });
    const requests: Array<
      {
        path: string;
        authorization: string | null;
        terminal: string | null;
        acceptance: string | null;
        body: unknown;
      }
    > = [];
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let cleaned!: () => void;
    const cleanupDone = new Promise<void>((resolve) => {
      cleaned = resolve;
    });
    let starts = 0, cancellations = 0, cleanups = 0, finalizations = 0;
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        if (request.method === "GET") return Response.json({ after_event_id: 3 });
        const path = new URL(request.url).pathname;
        requests.push({
          path,
          authorization: request.headers.get("authorization"),
          terminal: request.headers.get("X-Veryfront-Run-Terminal-Token"),
          acceptance: request.headers.get("X-Veryfront-Run-Dispatch-Acceptance"),
          body: await request.json(),
        });
        if (path.endsWith("/finalize") && ++finalizations === 1) {
          return new Response(null, { status: 503 });
        }
        return Response.json(
          path.endsWith("/heartbeats")
            ? { run_id: canonicalRunId, expires_at: new Date(Date.now() + 60_000).toISOString() }
            : { id: canonicalRunId, status: "completed" },
        );
      },
    );
    const input = {
      execution,
      runtimeInput: f.runtimeInput,
      apiUrl: `http://runtime-api.test:${server.addr.port}`,
      canonicalRunId,
      projectId,
      authToken: "test-invocation-credential",
      terminalToken: "test-terminal-credential",
      createResponse: async () => {
        starts++;
        bindDetachedExecutionPause(f.runtimeInput, () => true);
        bindDetachedExecutionCancellation(f.runtimeInput, () => {
          cancellations++;
        });
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              await finished;
              observeDetachedExecutionEvent(f.runtimeInput, "TextMessageContent", {
                delta: "Actual result",
              });
              observeDetachedExecutionEvent(f.runtimeInput, "RunFinished", {});
              controller.close();
            },
          }),
        );
      },
      cleanup: async () => {
        cleanups++;
        cleaned();
      },
    };
    const restore = __installOutboundFetchTransportForTests({
      fetch,
      pinnedFetch: (url, _addresses, init) => {
        const target = new URL(url);
        target.hostname = "127.0.0.1";
        return fetch(target, init);
      },
      resolveHost: () => Promise.resolve(["127.0.0.1"]),
    }, { allowedResolvedAddresses: ["127.0.0.1"] });
    try {
      const [first, duplicate] = await Promise.all([
        startDetachedProjectAgent(input),
        startDetachedProjectAgent(input),
      ]);
      assertEquals(first.status, 202);
      assertEquals(await first.json(), await duplicate.json());
      let duplicateCleanups = 0;
      const freshDuplicate = await startDetachedProjectAgent({
        ...input,
        runtimeInput: { ...f.runtimeInput },
        cleanup: async () => {
          duplicateCleanups++;
        },
      });
      assertEquals(freshDuplicate.status, 202);
      await freshDuplicate.text();
      assertEquals(duplicateCleanups, 1);
      assertEquals(starts, 1);
      assertEquals(cleanups, 0);
      assertEquals(requests.length, 1);
      assertEquals(requests[0]?.acceptance, "true");
      assertEquals(requests[0]?.authorization, "Bearer test-renewal-credential");
      assertEquals(requests[0]?.body, { lease_duration_seconds: 60 });
      finish();
      await cleanupDone;
      assertEquals(cleanups, 1);
      assertEquals(finalizations, 0);
      assertEquals(requests.length, 1);
      assertEquals(cancellations, 0);
    } finally {
      finish();
      await server.shutdown();
      restore();
    }
  });

  it("retries only before the acceptance heartbeat was sent", async () => {
    for (const failure of ["dns", "lost", 409, 502, 503]) {
      const f = await fixture();
      let resolutions = 0, heartbeats = 0, starts = 0;
      const restore = __installOutboundFetchTransportForTests({
        fetch,
        resolveHost: async () => {
          if (++resolutions === 1 && failure === "dns") throw new Error("Unresolved API host");
          return ["127.0.0.1"];
        },
        pinnedFetch: async (url) => {
          if (url.pathname.endsWith("/heartbeats")) {
            if (++heartbeats === 1) {
              if (failure === "lost") throw new Error("Lost response");
              if (typeof failure === "number") return new Response(null, { status: failure });
            }
            return Response.json({
              run_id: canonicalRunId,
              expires_at: new Date(Date.now() + 60_000).toISOString(),
            });
          }
          return Response.json({ after_event_id: 3 });
        },
      }, { allowedResolvedAddresses: ["127.0.0.1"] });
      try {
        const input = {
          execution: await parseDetachedExecution({
            rawBody: f.rawBody,
            runId: f.runId,
            projectId,
          }),
          runtimeInput: f.runtimeInput,
          apiUrl: "https://runtime-api.test",
          canonicalRunId,
          projectId,
          authToken: "test-invocation",
          terminalToken: "test-terminal",
          createResponse: async () => {
            starts++;
            observeDetachedExecutionEvent(f.runtimeInput, "RunFinished", {});
            return new Response("");
          },
          cleanup: async () => {},
        };
        const error = await assertRejects(() => startDetachedProjectAgent(input));
        if (failure === "dns") {
          assertEquals((error as { status?: number }).status, 503);
          const results = await Promise.all([
            startDetachedProjectAgent(input),
            startDetachedProjectAgent(input),
          ]);
          for (const result of results) {
            assertEquals(result.status, 202);
            await result.text();
          }
        } else {
          assertEquals((error as { status?: number }).status, 502);
          await assertRejects(() => startDetachedProjectAgent(input));
        }
        assertEquals(starts, failure === "dns" ? 1 : 0);
        assertEquals(heartbeats, 1);
      } finally {
        restore();
      }
    }
  });

  it("never starts or acknowledges custody when API rejects duplicate dispatch acceptance", async () => {
    const f = await fixture();
    let starts = 0, cleaned = 0, observed = 0;
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        if (request.method === "GET") return Response.json({ after_event_id: 3 });
        await request.text();
        observed++;
        return Response.json({ error: "already accepted" }, { status: 409 });
      },
    );
    const restore = __installOutboundFetchTransportForTests({
      fetch,
      pinnedFetch: (url, _addresses, init) => {
        const target = new URL(url);
        target.hostname = "127.0.0.1";
        return fetch(target, init);
      },
      resolveHost: () => Promise.resolve(["127.0.0.1"]),
    }, { allowedResolvedAddresses: ["127.0.0.1"] });
    try {
      await assertRejects(async () =>
        startDetachedProjectAgent({
          execution: await parseDetachedExecution({
            rawBody: f.rawBody,
            runId: f.runId,
            projectId,
          }),
          runtimeInput: f.runtimeInput,
          apiUrl: `http://runtime-api.test:${server.addr.port}`,
          canonicalRunId,
          projectId,
          authToken: "test-invocation-credential",
          terminalToken: "test-terminal-credential",
          createResponse: async () => {
            starts++;
            return new Response();
          },
          cleanup: async () => {
            cleaned++;
          },
        })
      );
      assertEquals(starts, 0);
      assertEquals(cleaned, 1);
      assertEquals(observed, 1);
    } finally {
      await server.shutdown();
      restore();
    }
  });
  it("expires the last acknowledged lease while renewal is blocked and never finalizes lost authority", async () => {
    const f = await fixture();
    const execution = await parseDetachedExecution({
      rawBody: f.rawBody,
      runId: f.runId,
      projectId,
    });
    let renewals = 0, finalizations = 0, cancellations = 0;
    let releaseRenewal!: () => void;
    const blockedRenewal = new Promise<void>((resolve) => {
      releaseRenewal = resolve;
    });
    let renewalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      renewalStarted = resolve;
    });
    let cleaned!: () => void;
    const cleanupDone = new Promise<void>((resolve) => {
      cleaned = resolve;
    });
    let closeExecution!: () => void;
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        if (request.method === "GET") return Response.json({ after_event_id: 3 });
        await request.text();
        if (new URL(request.url).pathname.endsWith("/finalize")) {
          finalizations++;
          return Response.json({ id: canonicalRunId });
        }
        renewals++;
        if (renewals > 1) {
          renewalStarted();
          await blockedRenewal;
        }
        return Response.json({
          run_id: canonicalRunId,
          expires_at: new Date(Date.now() + (renewals === 1 ? 250 : 60_000)).toISOString(),
        });
      },
    );
    const restore = __installOutboundFetchTransportForTests({
      fetch,
      pinnedFetch: (url, _addresses, init) => {
        const target = new URL(url);
        target.hostname = "127.0.0.1";
        return fetch(target, init);
      },
      resolveHost: () => Promise.resolve(["127.0.0.1"]),
    }, { allowedResolvedAddresses: ["127.0.0.1"] });
    try {
      const response = await startDetachedProjectAgent({
        execution,
        runtimeInput: f.runtimeInput,
        apiUrl: `http://runtime-api.test:${server.addr.port}`,
        canonicalRunId,
        projectId,
        authToken: "test-invocation-credential",
        terminalToken: "test-terminal-credential",
        createResponse: async () => {
          bindDetachedExecutionCancellation(f.runtimeInput, () => {
            cancellations++;
            closeExecution();
          });
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                closeExecution = () => controller.close();
              },
            }),
          );
        },
        cleanup: async () => {
          cleaned();
        },
      });
      assertEquals(response.status, 202);
      await started;
      await cleanupDone;
      assertEquals(cancellations, 1);
      assertEquals(finalizations, 0);
      releaseRenewal();
    } finally {
      releaseRenewal();
      await server.shutdown();
      restore();
    }
  });
});

it("persists real normal-agent model events before native terminal finalization", async () => {
  const f = await fixture();
  let toolEffects = 0;
  const model = scriptedModel([
    { toolCalls: [{ id: "native-local-call", name: "record_result", input: {} }] },
    { text: "Durable normal agent result." },
  ], {
    modelId: "test/native-detached-agent",
    only: "stream",
  });
  const observed: Array<{ path: string; body: Record<string, unknown> }> = [];
  let eventId = 3, externalSequence = 0;
  const entrySequences: number[] = [];
  let cleaned!: () => void;
  const done = new Promise<void>((resolve) => {
    cleaned = resolve;
  });
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
    if (request.method === "GET") return Response.json({ after_event_id: 3 });
    const path = new URL(request.url).pathname;
    const body = await request.json();
    observed.push({ path, body });
    if (path.endsWith("/heartbeats")) {
      return Response.json({
        run_id: canonicalRunId,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (path.endsWith("/events")) {
      const events: Array<{ type: string; modelCallId?: string; toolCallId?: string }> =
        body.events;
      const starts: Array<{ occurrence_id: string; event_index: number }> = body.tool_call_starts ??
        [];
      const firstEventId = eventId + 1;
      const observations: Array<{ kind: string; event_index: number }> =
        body.runtime_observations?.observations ?? [];
      for (const observation of observations) {
        if (observation.kind === "execution_entry") {
          entrySequences.push(externalSequence + observation.event_index + 1);
        }
      }
      eventId += events.length + starts.length + observations.length;
      externalSequence += events.length;
      return Response.json({
        run_id: canonicalRunId,
        latest_event_id: eventId,
        latest_external_event_sequence: externalSequence,
        appended_count: events.length,
        tool_call_admissions: starts.map((start) => ({
          occurrence_id: start.occurrence_id,
          admission_event_id: String(eventId),
          start_event_id: String(firstEventId + start.event_index),
          tool_call_id: events[start.event_index]?.toolCallId,
          public_tool_call_id: events[start.event_index]?.toolCallId,
          run_id: canonicalRunId,
          project_id: projectId,
        })),
        model_call_captures: events.filter((event) =>
          event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" &&
          typeof event.modelCallId === "string"
        ).map((
          event,
        ) => ({
          event_id: String(eventId),
          model_call_id: event.modelCallId,
          run_id: canonicalRunId,
          project_id: projectId,
        })),
      });
    }
    return Response.json({ id: canonicalRunId, status: "completed" });
  });
  const apiUrl = `http://runtime-api.test:${server.addr.port}`;
  const restore = __installOutboundFetchTransportForTests({
    fetch,
    pinnedFetch: (url, _addresses, init) => {
      const target = new URL(url);
      target.hostname = "127.0.0.1";
      return fetch(target, init);
    },
    resolveHost: () => Promise.resolve(["127.0.0.1"]),
  }, { allowedResolvedAddresses: ["127.0.0.1"] });
  try {
    const bindWriter = (cursor: { latestEventId: number; latestExternalEventSequence: number }) =>
      bindProjectEventWriter(
        f.runtimeInput,
        createProjectEventWriter({
          ...f.runtimeInput,
          apiUrl,
          canonicalRunId,
          projectId,
          token: f.execution.renewalToken,
          ...cursor,
        }),
      );
    const accepted = await startDetachedProjectAgent({
      execution: await parseDetachedExecution({ rawBody: f.rawBody, runId: f.runId, projectId }),
      runtimeInput: f.runtimeInput,
      apiUrl,
      canonicalRunId,
      projectId,
      authToken: "test-invocation-credential",
      terminalToken: "test-terminal-credential",
      createResponse: (cursor) => {
        bindWriter(cursor);
        return createRuntimeAgentStreamResponse(
          f.runtimeInput,
          agent({
            id: "writer",
            model: "test/native-detached-agent",
            system: "Reply briefly.",
            skills: false,
            security: false,
            tools: {
              record_result: tool({
                id: "record_result",
                description: "Record the owned test result.",
                inputSchema: defineSchema((v) => v.object({}))(),
                execute: () => {
                  assertEquals(JSON.stringify(observed).includes("tool_call_starts"), true);
                  toolEffects++;
                  return "Recorded.";
                },
              }),
            },
            resolveModelTransport: () => ({ model }),
          }),
          { sessionManager: new AgentRunSessionManager() },
        );
      },
      cleanup: async () => {
        cleaned();
      },
    });
    assertEquals(accepted.status, 202);
    await done;
    assertEquals(model.callCount, 2);
    assertEquals(toolEffects, 1);
    assertEquals(observed[0]?.path, `/runs/${canonicalRunId}/heartbeats`);
    assertEquals(observed.at(-1)?.path, `/runs/${canonicalRunId}/finalize`);
    assertEquals(observed.at(-1)?.body, {
      status: "completed",
      final_text: "Durable normal agent result.",
    });
    const batches = observed.filter((request) => request.path.endsWith("/events"));
    assertEquals(batches.length > 0, true);
    const persisted = batches.flatMap(({ body }) => body.events as { type: string }[]);
    assertEquals(
      recoverNativeText(
        persisted.map((payload, index) => ({
          eventType: payload.type,
          externalSequence: index + 1,
          payload,
        })),
      ),
      "Durable normal agent result.",
    );
    // The public context and its private entry proof advance the durable cursor from 3 to 5.
    assertEquals(batches[0]?.body.expected_previous_external_event_sequence, 0);
    const first = batches[0]?.body.events as Array<{ type: string; kind: string }>;
    assertEquals(first.map(({ type, kind }) => [type, kind]), [[
      "RUNTIME_EVENT_RECORDED",
      "runtime_context",
    ]]);
    assertEquals(entrySequences, [1]);
    const modelBatch = batches[1]?.body;
    if (!modelBatch) throw new Error("Missing model capture batch");
    assertEquals(modelBatch.expected_previous_event_id, 5);
    assertEquals(
      (modelBatch.events as Array<{ type: string }>).some((event) =>
        event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED"
      ),
      true,
    );
    assertEquals(JSON.stringify(batches).includes("Durable normal agent result."), true);
  } finally {
    await server.shutdown();
    restore();
  }
});

it("refuses a late execution response after its acknowledged lease expired", async () => {
  const f = await fixture();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let cancelled!: () => void;
  const expired = new Promise<void>((resolve) => {
    cancelled = resolve;
  });
  let streamCancellations = 0, cleanups = 0;
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
    if (request.method === "GET") return Response.json({ after_event_id: 3 });
    await request.text();
    if (request.headers.has("X-Veryfront-Run-Dispatch-Acceptance")) {
      return Response.json({
        run_id: canonicalRunId,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    return Response.json({ error: "lost" }, { status: 409 });
  });
  const restore = __installOutboundFetchTransportForTests({
    fetch,
    pinnedFetch: (url, _addresses, init) => {
      const target = new URL(url);
      target.hostname = "127.0.0.1";
      return fetch(target, init);
    },
    resolveHost: () => Promise.resolve(["127.0.0.1"]),
  }, { allowedResolvedAddresses: ["127.0.0.1"] });
  try {
    const result = startDetachedProjectAgent({
      execution: await parseDetachedExecution({ rawBody: f.rawBody, runId: f.runId, projectId }),
      runtimeInput: f.runtimeInput,
      apiUrl: `http://runtime-api.test:${server.addr.port}`,
      canonicalRunId,
      projectId,
      authToken: "invocation",
      terminalToken: "terminal",
      createResponse: async () => {
        bindDetachedExecutionCancellation(f.runtimeInput, cancelled);
        entered();
        await pending;
        return new Response(
          new ReadableStream({
            cancel() {
              streamCancellations++;
            },
          }),
        );
      },
      cleanup: async () => {
        cleanups++;
      },
    });
    // Attach rejection handling before waiting for entry: a startup failure must
    // never become an uncaught rejection or leave the checkpoint promise hanging.
    const settled = result.then(
      () => ({ error: undefined }),
      (error: unknown) => ({ error }),
    );
    await Promise.race([
      started,
      settled.then(({ error }) => {
        throw error ?? new Error("Execution ended before entry");
      }),
    ]);
    await expired;
    release();
    await assertRejects(() => result, Error, "lease expired");
    assertEquals(streamCancellations, 1);
    assertEquals(cleanups, 1);
  } finally {
    release();
    await server.shutdown();
    restore();
  }
});

it("accepts only exact safe numeric snapshot cursors without string or bigint coercion", async () => {
  let snapshotCursor: unknown = 0;
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
    if (request.method === "GET") return Response.json({ after_event_id: snapshotCursor });
    await request.text();
    return Response.json(
      new URL(request.url).pathname.endsWith("/heartbeats")
        ? { run_id: canonicalRunId, expires_at: new Date(Date.now() + 60_000).toISOString() }
        : { id: canonicalRunId, status: "failed" },
    );
  });
  const restore = __installOutboundFetchTransportForTests({
    fetch,
    pinnedFetch: (url, _addresses, init) => {
      const target = new URL(url);
      target.hostname = "127.0.0.1";
      return fetch(target, init);
    },
    resolveHost: () => Promise.resolve(["127.0.0.1"]),
  }, { allowedResolvedAddresses: ["127.0.0.1"] });
  try {
    for (
      const value of [
        0,
        Number.MAX_SAFE_INTEGER,
        -1,
        1.5,
        Number.MAX_SAFE_INTEGER + 1,
        "3",
        "9007199254740993",
      ]
    ) {
      snapshotCursor = value;
      const f = await fixture();
      let starts = 0;
      let settle!: () => void;
      const done = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const result = startDetachedProjectAgent({
        execution: await parseDetachedExecution({ rawBody: f.rawBody, runId: f.runId, projectId }),
        runtimeInput: f.runtimeInput,
        apiUrl: `http://runtime-api.test:${server.addr.port}`,
        canonicalRunId,
        projectId,
        authToken: "test-invocation",
        terminalToken: "test-terminal",
        createResponse: async (cursor) => {
          starts++;
          assertEquals(cursor.latestEventId, value);
          return new Response("");
        },
        cleanup: async () => {
          settle();
        },
      });
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
        const response = await result;
        assertEquals(response.status, 202);
        await response.text();
        assertEquals(starts, 1);
      } else {
        await assertRejects(() => result);
        assertEquals(starts, 0);
      }
      await done;
    }
  } finally {
    await server.shutdown();
    restore();
  }
});

it("native boundaries wait for multi-chunk text acknowledgements", async () => {
  const { AgentRuntime } = await import("#veryfront/agent/runtime/index.ts");
  const { createRecoveryStreamBarrier } = await import(
    "#veryfront/runtime/recovery-stream-barrier.ts"
  );
  const { parseSseJsonEvents } = await import("#veryfront/internal-agents/ag-ui-sse.ts");
  const signal = new AbortController().signal;
  const barrier = createRecoveryStreamBarrier(signal);
  const text = createNativeTextAccumulator("");
  const model = scriptedModel([{
    parts: [
      { type: "text-delta", text: "Multi" },
      { type: "text-delta", text: " chunk" },
      { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 1, outputTokens: 2 } },
    ],
  }], { only: "stream" });
  let sealed: string | undefined;
  let releaseText!: () => void;
  const textGate = new Promise<void>((resolve) => {
    releaseText = resolve;
  });
  const runtime = new AgentRuntime("delayed-text-ack", {
    model: "veryfront-cloud/openai/gpt-5.4",
    system: "Synthetic",
    skills: false,
  }, {
    resolveModelRuntime: () => model,
    drainRecoveryStream: async (controller) => {
      if (model.callCount > 0) releaseText();
      await barrier.drain(controller);
    },
    persistRecoveryBoundary: (boundary) => {
      if (boundary.runtimeContinuation?.completed) releaseText();
      const acknowledged = text.checkpoint();
      if (boundary.runtimeContinuation?.completed) sealed = acknowledged;
      return Promise.resolve();
    },
  });
  const reader = (await runtime.stream([
    { id: "user", role: "user", parts: [{ type: "text", text: "Finish" }] },
  ])).getReader();
  let sequence = 0;
  const errors: unknown[] = [];
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    if (barrier.consume(next.value)) continue;
    for (const event of parseSseJsonEvents(new TextDecoder().decode(next.value)).events) {
      if (event.type === "error") errors.push(event);
      if (!["text-start", "text-delta", "text-end"].includes(String(event.type))) continue;
      // Model production continues while this authenticated append is pending.
      await textGate;
      const types: Record<string, string> = {
        "text-start": "TEXT_MESSAGE_START",
        "text-end": "TEXT_MESSAGE_END",
        "text-delta": "TEXT_MESSAGE_CONTENT",
      };
      const type = types[String(event.type)]!;
      text.observe({
        eventType: type,
        externalSequence: ++sequence,
        payload: {
          type,
          messageId: "assistant",
          contentId: event.id,
          role: "assistant",
          delta: event.delta,
        },
      });
    }
  }
  reader.releaseLock();
  assertEquals(errors, []);
  assertEquals(sealed, "Multi chunk");
});
