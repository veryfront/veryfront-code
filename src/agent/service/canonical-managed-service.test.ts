import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  readIngressCredential,
  sealIngressCredentials,
} from "#veryfront/security/http/ingress-credentials.ts";
import { createCanonicalManagedBrokerService } from "./canonical-managed-service.ts";
import { managedStart } from "../../../tests/fixtures/managed-executor-start.ts";
import { publicationBinding } from "../../../tests/fixtures/canonical-managed-broker.ts";
import {
  invocation,
  options,
  projectId,
  signedRequest,
  userId,
} from "./broker-ingress.test-helpers.ts";
import type { ManagedExecutorRuntime } from "../hosted/managed-executor-broker.ts";
import type { ExecutorToolCapability } from "../hosted/executor-tool-bridge.ts";
import type { HostedExecutorSessionClock } from "../hosted/executor-session.ts";
import type { AgUiResumeValue } from "../ag-ui/tool-shared.ts";

const canonicalId = "30000000-3000-4000-8000-300000000001";
const sourceId = "00000000-0000-4000-8000-000000000099";

// Synthetic executor and API transports exercise the real canonical adapter,
// persistence and run owner. Real executor-session behavior is tested separately.
async function fixture(
  mode: "cancel" | "resume" | "api-tools" | "api-tools-parallel" | "api-tools-early" = "cancel",
  holdCleanup = false,
  prepareFailure?: { value: unknown },
  negotiate = true,
  deadline?: { at: string; clock: HostedExecutorSessionClock; preparation?: Promise<void> },
) {
  const base = invocation();
  const body = invocation({
    run: {
      ...base.run,
      ...(deadline ? { effectiveDeadlineAt: deadline.at } : {}),
      eventCursor: {
        canonicalRunId: canonicalId,
        latestEventId: 0,
        latestExternalEventSequence: 0,
      },
      project: { ...base.run.project, runtimeTargetBranchName: "main" },
    },
    sourceProject: {
      projectId: sourceId,
      projectSlug: "private-source",
      runtimeTargetKind: "environment",
      runtimeTargetEnvironmentId: "00000000-0000-4000-8000-000000000098",
      runtimeTargetEnvironmentName: "Production",
    },
    agentEntrypoint: { path: "agents/selected.ts" },
    ...(mode.startsWith("api-tools")
      ? { tools: [{ name: "review_claim", parameters: { type: "object" } }] }
      : {}),
    credentials: {
      authToken: "api-auth-token",
      sourceAuthToken: "source-read-token",
      inferenceAuthToken: "inference-token",
    },
  });
  Object.assign(body, { accountAgentPublication: publicationBinding() });
  if (negotiate) {
    Object.assign(body, {
      projectEventPersistence: {
        mode: "runtime-owned-v1",
        canonicalRunId: canonicalId,
        latestEventId: 0,
        latestExternalEventSequence: 0,
      },
      platformToolDependencies: [],
    });
  }
  const signed = await signedRequest(body, { projectId: sourceId, audience: "private-source" });
  const terminal = `header.${
    btoa(
      JSON.stringify({
        runId: "run-1",
        canonicalRunId: canonicalId,
        tokenUse: "run_event_writer",
        writerPurpose: "current_run_terminal",
        dispatchNonce: "33333333-3333-4333-8333-333333333333",
      }),
    )
  }.signature`;
  signed.request.headers.set("x-veryfront-run-terminal-token", terminal);
  const entered = Promise.withResolvers<void>(),
    cleanupEntered = Promise.withResolvers<void>(),
    cleanupRelease = Promise.withResolvers<void>();
  const executeRelease = Promise.withResolvers<void>();
  const finalizations: string[] = [], resumed: AgUiResumeValue[] = [];
  const executionController = new AbortController();
  const runtimeController = new AbortController();
  let prepared = 0, started = 0, cleaned = 0, cursor = 0;
  let signal: AbortSignal | undefined;
  let apiTools: ExecutorToolCapability | undefined;
  let wait: ((toolCallId: string) => Promise<AgUiResumeValue>) | undefined;
  const service = createCanonicalManagedBrokerService({
    accountAgentPublications: true,
    responseMode: "sse",
    ...(deadline ? { clock: deadline.clock } : {}),
    apiUrl: "https://api.example.test",
    resolveProvider: () => "openai",
    auth: {
      async authenticateRequest(request) {
        assertEquals(request.headers.get("authorization"), null);
        const value = readIngressCredential(request, "authorization");
        return value === "Bearer control-token"
          ? { userId: "controller", authToken: "control-token" }
          : Response.json({ errorCode: "UNAUTHENTICATED" }, { status: 401 });
      },
      verifyRunCancellationToken: async (input) =>
        input.token === "control-token" && input.runId === "run-1",
      verifyRunResumeToken: async (input) =>
        input.token === "control-token" && input.runId === "run-1",
    },
    resolveIngressOptions: () => ({
      ...options(signed.publicKeyPem),
      projectId: sourceId,
      audience: "private-source",
      expectedOwner: { scopeKind: "project", projectId: sourceId },
    }),
    fetch: async (request, init) => {
      const r = new Request(request, init), url = new URL(r.url);
      assertEquals(
        r.headers.get("authorization"),
        url.pathname.endsWith("/events") ? "Bearer run-event-token" : "Bearer api-auth-token",
      );
      if (url.pathname.endsWith("/runtime/admission")) {
        assertEquals(r.headers.get("x-veryfront-run-terminal-token"), terminal);
        assertEquals(await r.json(), { latest_event_id: 0, latest_external_event_sequence: 0 });
        return Response.json({
          version: 1,
          accepted: true,
          identity: {
            project_id: projectId,
            canonical_run_id: canonicalId,
            public_run_id: base.run.runId,
          },
          generation: {
            worker_id: "worker",
            dispatch_nonce: "33333333-3333-4333-8333-333333333333",
            transport_recovery_attempt: 0,
          },
          lease_remaining_ms: 1000,
          acknowledged_event_id: 0,
          acknowledged_external_sequence: 0,
        });
      }
      if (r.method === "GET") return Response.json({ id: canonicalId, status: "running" });
      if (url.pathname.endsWith("/events")) {
        const value = await r.json();
        cursor += value.events.length;
        return Response.json({
          run_id: canonicalId,
          latest_event_id: cursor,
          latest_external_event_sequence: 0,
          appended_count: value.events.length,
        });
      }
      assertEquals(r.headers.get("x-veryfront-run-terminal-token"), terminal);
      const status = url.pathname.endsWith("/cancel") ? "cancelled" : (await r.json()).status;
      finalizations.push(status);
      return Response.json({ id: canonicalId, status });
    },
    async prepareExecutor(input) {
      prepared++;
      signal = input.signal;
      wait = input.waitForToolResult;
      apiTools = input.apiTools;
      if (deadline?.preparation) {
        entered.resolve();
        await deadline.preparation;
      }
      if (prepareFailure) throw prepareFailure.value;
      const start = managedStart({ agentId: "builder" });
      start.trustedRuntime = {
        projectToolNames: [],
        sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
      };
      start.installation.owner = { scopeKind: "project", projectId: sourceId };
      start.installation.agentEntrypoint = { path: "agents/selected.ts" };
      start.installation.grant.execution = {
        kind: "canonical",
        providerReplay: "disabled",
        projectId,
        conversationId: base.run.conversationId,
        runId: "run-1",
        messageId: base.run.messageId,
        userId,
        projectSlug: "demo-project",
      };
      return {
        start,
        messages: [],
        executionSignal: executionController.signal,
        async cleanup() {
          cleaned++;
          cleanupEntered.resolve();
          if (holdCleanup) await cleanupRelease.promise;
        },
      };
    },
    broker: {
      async start(input) {
        started++;
        if (mode.startsWith("api-tools")) {
          assertEquals(
            input.tools.sources.size,
            0,
            "Providing a capability must not grant tools automatically",
          );
        }
        input.bindSessionOwnedWork!((operation) => operation());
        const settled = Promise.withResolvers<void>();
        let sourceEnded = false, closeRequested = false;
        const runtime: ManagedExecutorRuntime = {
          definition: { id: "builder", name: "Builder", description: "", instructions: "Work" },
          modelId: input.installation.grant.defaultModelId,
          runtimeKind: "framework",
          accepted: false,
          signal: AbortSignal.any([input.session.preparationSignal!, runtimeController.signal]),
          settled: settled.promise,
          runOwned: (operation) => operation(),
          accept() {
            Object.defineProperty(runtime, "accepted", { value: true });
          },
          close(reason = "canceled") {
            closeRequested = true;
            runtimeController.abort();
            if (sourceEnded) settled.resolve();
            return Promise.resolve({ reason, release: "released" });
          },
          agent: {
            async stream() {
              return {
                steps: Promise.resolve([]),
                toUIMessageStream() {
                  return (async function* () {
                    try {
                      yield { type: "start", messageId: base.run.messageId } as const;
                      if (mode === "api-tools-early") {
                        yield {
                          type: "tool-input-start",
                          toolCallId: "tool_1",
                          toolName: "review_claim",
                        } as const;
                        yield {
                          type: "tool-input-available",
                          toolCallId: "tool_1",
                          toolName: "review_claim",
                          input: {},
                        } as const;
                        entered.resolve();
                        await executeRelease.promise;
                      }
                      if (mode === "resume" || mode.startsWith("api-tools")) {
                        const result = mode === "api-tools-parallel"
                          ? Promise.all(
                            ["tool_1", "tool_2"].map((toolCallId) =>
                              apiTools!.source.executeTool("review_claim", {}, {
                                ...apiTools!.context,
                                toolCallId,
                              })
                            ),
                          )
                            .then((result) => ({ result, isError: false }))
                          : mode.startsWith("api-tools")
                          ? apiTools!.source.executeTool("review_claim", {}, {
                            ...apiTools!.context,
                            toolCallId: "tool_1",
                          })
                            .then((result) => ({ result, isError: false }))
                          : wait!("tool_1");
                        entered.resolve();
                        resumed.push(await result);
                        yield { type: "text-start", id: "text" } as const;
                        yield { type: "text-delta", id: "text", delta: "Approved" } as const;
                        yield { type: "text-end", id: "text" } as const;
                        yield { type: "finish", finishReason: "stop" } as const;
                      } else {
                        entered.resolve();
                        if (!runtime.signal.aborted) {
                          await new Promise<void>((resolve) =>
                            runtime.signal.addEventListener("abort", () => resolve(), {
                              once: true,
                            })
                          );
                        }
                        throw new DOMException("Execution canceled", "AbortError");
                      }
                    } finally {
                      sourceEnded = true;
                      if (closeRequested) settled.resolve();
                    }
                  })();
                },
              };
            },
          },
        };
        return runtime;
      },
    },
  });
  async function control(operation: "cancel" | "resume", value: unknown, target = "run-1") {
    const request = sealIngressCredentials(
      new Request(
        `https://broker.test/api/control-plane/runs/${target}${
          operation === "resume" ? "/resume" : ""
        }`,
        {
          method: operation === "resume" ? "POST" : "DELETE",
          headers: { authorization: "Bearer control-token", "content-type": "application/json" },
          body: JSON.stringify(value),
        },
      ),
    );
    return service[operation].handle(request, { runId: target });
  }
  return {
    service,
    allowExecution: () => executeRelease.resolve(),
    entered: entered.promise,
    cleanupEntered: cleanupEntered.promise,
    release: () => cleanupRelease.resolve(),
    finalizations,
    resumed,
    control,
    start: (requestSignal?: AbortSignal) =>
      service.handle(
        sealIngressCredentials(
          new Request(signed.request.clone(), {
            ...(requestSignal ? { signal: requestSignal } : {}),
          }),
        ),
      ),
    abortExecution: () => executionController.abort(),
    abortRuntime: () => runtimeController.abort(),
    get signal() {
      return signal;
    },
    get prepared() {
      return prepared;
    },
    get started() {
      return started;
    },
    get cleaned() {
      return cleaned;
    },
    lateWait: () => wait!("late_tool"),
    get apiTools() {
      return apiTools!;
    },
  };
}

describe("canonical active-run drain", () => {
  it("preserves admitted execution and authenticated resume while refusing new starts", async () => {
    const f = await fixture("resume");
    let reading: Promise<string> | undefined;
    try {
      const response = await f.start();
      reading = response.text();
      await f.entered;
      let finished = false;
      const draining = f.service.drain({ timeoutMs: 1000 }).then((result) => {
        finished = true;
        return result;
      });
      await Promise.resolve();
      assertEquals(finished, false);
      assertEquals(f.signal?.aborted, false);
      assertEquals((await f.start()).status, 503);
      assertEquals(f.started, 1);
      assertEquals(
        (await f.control("resume", {
          type: "tool_result",
          toolCallId: "tool_1",
          result: "Approved",
        })).status,
        200,
      );
      assert((await reading).includes("Approved"));
      assertEquals(await draining, true);
      assertEquals(f.cleaned, 1);
    } finally {
      await f.service.close();
      await reading;
    }
  });

  it("keeps authenticated cancellation available during drain", async () => {
    const f = await fixture("cancel");
    let reading: Promise<string> | undefined;
    try {
      const response = await f.start();
      reading = response.text();
      await f.entered;
      const draining = f.service.drain({ timeoutMs: 1000 });
      assertEquals((await f.control("cancel", {})).status, 202);
      await reading;
      assertEquals(await draining, true);
      assertEquals(f.cleaned, 1);
    } finally {
      await f.service.close();
      await reading;
    }
  });

  it("returns a bounded timeout, then existing close cancels and settles owned work", async () => {
    const f = await fixture("cancel");
    let reading: Promise<string> | undefined;
    try {
      const response = await f.start();
      reading = response.text();
      await f.entered;
      assertEquals(await f.service.drain({ timeoutMs: 5 }), false);
      assertEquals(f.signal?.aborted, false);
      await f.service.close();
      await reading;
      assertEquals(f.cleaned, 1);
      assertEquals(f.service.active, 0);
    } finally {
      await f.service.close();
      await reading;
    }
  });
});

describe("canonical managed service ownership", () => {
  it("routes two simultaneous API calls through authenticated out-of-order resumes", async () => {
    const f = await fixture("api-tools-parallel");
    let reading: Promise<string> | undefined;
    try {
      const response = await f.start();
      reading = response.text();
      assertEquals(response.status, 200);
      await f.entered;
      assertEquals(
        (await f.control("resume", { type: "tool_result", toolCallId: "tool_2", result: "second" }))
          .status,
        200,
      );
      assertEquals(
        (await f.control("resume", { type: "tool_result", toolCallId: "tool_1", result: "first" }))
          .status,
        200,
      );
      assert((await reading).includes("event: RunFinished"));
      assertEquals(f.resumed, [{ result: ["first", "second"], isError: false }]);
    } finally {
      await f.service.close();
      await reading;
    }
  });
  it("cancels all simultaneous API result waits through the same run owner", async () => {
    const f = await fixture("api-tools-parallel", true);
    let reading: Promise<string> | undefined;
    try {
      const response = await f.start();
      reading = response.text();
      assertEquals(response.status, 200);
      await f.entered;
      assertEquals((await f.control("cancel", { confirmStopped: true })).status, 202);
      await f.cleanupEntered;
      f.release();
      assertEquals((await reading).includes("event: RunFinished"), false);
      assertEquals(f.resumed, []);
      const stopped = await f.control("cancel", { confirmStopped: true });
      assertEquals(stopped.status, 200);
      assertEquals(await stopped.json(), { accepted: true, stopped: true });
    } finally {
      f.release();
      await f.service.close();
      await reading;
    }
  });

  it("binds API-declared tools to the same authenticated resume owner and retires the capability", async () => {
    const f = await fixture("api-tools", true);
    let reading: Promise<string> | undefined;
    try {
      const response = await f.start();
      assertEquals(response.status, 200);
      reading = response.text();
      await f.entered;
      assertEquals(f.apiTools.context.projectId, projectId);
      assertEquals([...f.apiTools.allowedToolNames], ["review_claim"]);
      const result = { type: "tool_result", toolCallId: "tool_1", result: { approved: true } };
      assertEquals((await f.control("resume", result, "run_foreign")).status, 403);
      assertEquals((await f.control("resume", result)).status, 200);
      await f.cleanupEntered;
      f.release();
      assert((await reading).includes("event: RunFinished"));
      assertEquals(f.resumed, [{ result: { approved: true }, isError: false }]);
      await assertRejects(
        () => f.apiTools.source.listTools(f.apiTools.context),
        Error,
        "ownership has ended",
      );
      await assertRejects(() =>
        f.apiTools.source.executeTool("review_claim", {}, {
          ...f.apiTools.context,
          toolCallId: "late",
        })
      );
    } finally {
      f.release();
      await f.service.close();
      await reading;
    }
  });

  for (const cancellation of ["request", "execution", "runtime", "body"] as const) {
    it(`retires a pending host-tool wait on ${cancellation} cancellation`, async () => {
      const f = await fixture("resume");
      const requestController = new AbortController();
      let reading: Promise<unknown> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const response = await f.start(requestController.signal);
        assertEquals(response.status, 200);
        if (cancellation !== "body") reading = response.text();
        await f.entered;
        assertEquals(f.service.active, 1);
        if (cancellation === "request") requestController.abort();
        else if (cancellation === "execution") f.abortExecution();
        else if (cancellation === "runtime") f.abortRuntime();
        else reading = response.body!.cancel();
        await Promise.race([
          reading,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Tool wait retained canceled execution")),
              1000,
            );
          }),
        ]);
        assertEquals(f.service.active, 0);
        assertEquals(f.cleaned, 1);
        assertEquals(f.resumed, []);
      } finally {
        clearTimeout(timer);
        f.release();
        await f.service.close();
        await reading?.catch(() => {});
      }
    });
  }

  it("refuses an unnegotiated API invocation before policy preparation or allocation", async () => {
    const f = await fixture("cancel", false, undefined, false);
    try {
      assertEquals((await f.start()).status, 503);
      assertEquals(f.prepared, 0);
      assertEquals(f.started, 0);
    } finally {
      await f.service.close();
    }
  });

  it("cancels the admitted run and confirms stopped only after cleanup settles", async () => {
    const f = await fixture("cancel", true);
    let reading: Promise<string> | undefined;
    try {
      const response = await f.start();
      assertEquals(response.status, 200);
      reading = response.text();
      await f.entered;
      const foreign = await f.control("cancel", {}, "run_foreign");
      assertEquals(foreign.status, 403);
      assertEquals(f.signal?.aborted, false);
      const cancel = await f.control("cancel", { confirmStopped: true });
      assertEquals(cancel.status, 202);
      assertEquals(await cancel.json(), { accepted: true, stopped: false });
      assertEquals(f.signal?.aborted, true);
      await f.cleanupEntered;
      assertEquals(f.service.active, 1);
      f.release();
      await reading;
      const stopped = await f.control("cancel", { confirmStopped: true });
      assertEquals(stopped.status, 200);
      assertEquals(await stopped.json(), { accepted: true, stopped: true });
      assertEquals(f.finalizations, []);
      assertEquals(f.cleaned, 1);
    } finally {
      f.release();
      await f.service.close();
      await reading;
    }
  });
  for (const value of [new Error("Synthetic policy failure"), undefined]) {
    it(`retires ownership after a preparation rejection (${value === undefined ? "undefined" : "error"})`, async () => {
      const f = await fixture("cancel", false, { value });
      try {
        const response = await f.start();
        assertEquals(response.status, 500);
        assertEquals(f.started, 0);
        assertEquals(f.service.active, 0);
        const stopped = await f.control("cancel", { confirmStopped: true });
        assertEquals(stopped.status, 200);
        assertEquals(await stopped.json(), { accepted: true, stopped: true });
      } finally {
        await f.service.close();
      }
      assertEquals((await f.control("cancel", {})).status, 503);
    });
  }
  it("retains a pre-start cancellation so a delayed valid invocation cannot allocate", async () => {
    const f = await fixture();
    try {
      await f.control("cancel", {});
      const response = await f.start();
      assertEquals(response.status, 409);
      assertEquals(f.prepared, 0);
      assertEquals(f.started, 0);
    } finally {
      await f.service.close();
    }
  });
  it("resumes the same owner, preserves duplicate/conflict semantics and retires its host callback", async () => {
    const f = await fixture("resume", true);
    let reading: Promise<string> | undefined;
    const result = { type: "tool_result", toolCallId: "tool_1", result: { approved: true } };
    try {
      const response = await f.start();
      assertEquals(response.status, 200);
      reading = response.text();
      await f.entered;
      assertEquals((await f.control("resume", result, "run_foreign")).status, 403);
      assertEquals((await f.control("resume", result)).status, 200);
      await f.cleanupEntered;
      assertEquals((await f.control("resume", result)).status, 200);
      assertEquals(
        (await f.control("resume", { ...result, result: { approved: false } })).status,
        409,
      );
      f.release();
      const wire = await reading;
      assert(wire.includes("event: RunFinished"));
      assertEquals(f.resumed, [{ result: { approved: true }, isError: false }]);
      assertEquals(f.finalizations, []);
      assertThrows(() => f.lateWait(), Error, "ownership has ended");
    } finally {
      f.release();
      await f.service.close();
      await reading;
    }
  });
});

function deadlineClock() {
  let now = 5000;
  const pending = new Map<object, { run: () => void; due: number; delay: number }>();
  const clock: HostedExecutorSessionClock = {
    now: () => now,
    schedule(run, delay) {
      const key = {};
      pending.set(key, { run, due: now + delay, delay });
      return key;
    },
    cancel(key) {
      pending.delete(key as object);
    },
  };
  return {
    clock,
    pending,
    advance(to: number) {
      now = to;
      for (const [key, task] of [...pending]) {
        if (task.due <= now) {
          pending.delete(key);
          task.run();
        }
      }
    },
  };
}

describe("canonical signed run deadlines", () => {
  it("refuses an expired signed deadline before deployment preparation or allocation", async () => {
    const timer = deadlineClock();
    const f = await fixture("cancel", false, undefined, true, {
      at: new Date(4999).toISOString(),
      clock: timer.clock,
    });
    let reading: Promise<string> | undefined;
    try {
      const response = await f.start();
      reading = response.text();
      assertEquals(response.status, 409);
      assertEquals(f.prepared, 0);
      assertEquals(f.started, 0);
      assertEquals(timer.pending.size, 0);
    } finally {
      await f.service.close();
      await reading;
    }
  });
  it("cancels active execution at its signed deadline and releases its timer", async () => {
    const timer = deadlineClock();
    const f = await fixture("cancel", false, undefined, true, {
      at: new Date(6000).toISOString(),
      clock: timer.clock,
    });
    let reading: Promise<string> | undefined;
    try {
      const response = await f.start();
      reading = response.text();
      assertEquals(response.status, 200);
      await f.entered;
      timer.advance(6000);
      const wire = await reading;
      assertEquals(f.signal?.aborted, true);
      assertEquals(wire.includes("event: RunFinished"), false);
      assertEquals(timer.pending.size, 0);
    } finally {
      await f.service.close();
      await reading;
    }
  });
  it("refuses allocation when policy preparation returns after the deadline", async () => {
    const timer = deadlineClock(), policy = Promise.withResolvers<void>();
    const f = await fixture("cancel", false, undefined, true, {
      at: new Date(6000).toISOString(),
      clock: timer.clock,
      preparation: policy.promise,
    });
    try {
      const response = f.start();
      await f.entered;
      timer.advance(6000);
      policy.resolve();
      const result = await response;
      await result.text();
      assertEquals(f.signal?.aborted, true);
      assertEquals(f.started, 0);
      assertEquals(f.cleaned, 1);
      assertEquals(timer.pending.size, 0);
    } finally {
      policy.resolve();
      await f.service.close();
    }
  });
  it("bounds distant deadline timers and cancels them on preparation failure", async () => {
    const timer = deadlineClock();
    const policy = Promise.withResolvers<void>();
    const f = await fixture("cancel", false, { value: new Error("policy failure") }, true, {
      at: "2099-01-01T00:00:00Z",
      clock: timer.clock,
      preparation: policy.promise,
    });
    try {
      const response = f.start();
      await f.entered;
      assertEquals([...timer.pending.values()][0]?.delay, 1000);
      policy.resolve();
      await (await response).text();
      assertEquals(f.started, 0);
      assertEquals(timer.pending.size, 0);
    } finally {
      policy.resolve();
      await f.service.close();
    }
  });
});

Deno.test("canonical API results are accepted after publication and before tool execution starts", async () => {
  const f = await fixture("api-tools-early");
  let body: Promise<string> | undefined;
  try {
    const response = await f.start();
    body = response.text();
    await f.entered;
    assertEquals(f.resumed.length, 0);
    const unknown = await f.control("resume", {
      type: "tool_result",
      toolCallId: "unknown",
      result: "foreign",
      isError: false,
    });
    assertEquals(unknown.status, 409);
    const early = await f.control("resume", {
      type: "tool_result",
      toolCallId: "tool_1",
      result: "early-result",
      isError: false,
    });
    assertEquals(early.status, 200);
    f.allowExecution();
    await body;
    assertEquals(f.resumed, [{ result: "early-result", isError: false }]);
  } finally {
    f.allowExecution();
    await f.service.close();
    await body?.catch(() => {});
  }
});
