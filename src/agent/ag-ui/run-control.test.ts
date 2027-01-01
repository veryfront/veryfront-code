import "#veryfront/schemas/_test-setup.ts";
import { AG_UI_MAX_REQUEST_BODY_BYTES } from "./request-shared.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createAgUiCancelHandler,
  createAgUiResumeHandler,
  getAgUiResumeSignalSchema,
} from "./run-control.ts";
import { RunCancelledError, RunResumeSessionManager } from "../runtime/index.ts";

// Every run control handler now requires an authority decision, so the
// behavioural tests below state one explicitly. `run-control-authorization.test.ts`
// covers what happens when the decision is negative or missing.
const allowRunControl = () => true;

describe("agent/ag-ui-run-control", () => {
  it("exports the canonical public resume signal schema", () => {
    assertEquals(
      getAgUiResumeSignalSchema().parse({
        type: "tool_result",
        toolCallId: "tool_1",
        result: { ok: true },
      }),
      {
        type: "tool_result",
        toolCallId: "tool_1",
        result: { ok: true },
        isError: false,
      },
    );
  });

  it("accepts a derived resume tool call id above the public 128-character bound", () => {
    const toolCallId = `${"a".repeat(128)}:resume-1`;
    assertEquals(
      getAgUiResumeSignalSchema().parse({ type: "tool_result", toolCallId, result: { ok: true } })
        .toolCallId,
      toolCallId,
    );
  });

  for (const operation of ["resume", "cancel"] as const) {
    for (const callback of ["resolve", "authorize"] as const) {
      it(`bounds standalone ${operation} bodies before the ${callback} callback reads them`, async () => {
        let calls = 0;
        let cancelled = false;
        let pulls = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls++;
            controller.enqueue(new TextEncoder().encode(pulls <= 40 ? " ".repeat(65_536) : "{}"));
            if (pulls === 41) controller.close();
          },
          cancel() {
            cancelled = true;
          },
        });
        const createHandler = operation === "resume"
          ? createAgUiResumeHandler
          : createAgUiCancelHandler;
        const handler = createHandler({
          sessionManager: new RunResumeSessionManager<{ result: unknown; isError: boolean }>(),
          ...(callback === "resolve"
            ? {
              resolveRunId: async ({ request }: { request: Request }) => {
                calls++;
                await request.json();
                return "run-large";
              },
            }
            : {}),
          authorizeRunControl: async ({ request }) => {
            calls++;
            await request.json();
            return false;
          },
        });
        const response = await handler(
          new Request(
            `https://example.test/api/runs/run-large${operation === "resume" ? "/resume" : ""}`,
            {
              method: operation === "resume" ? "POST" : "DELETE",
              body,
              ...{ duplex: "half" },
            },
          ),
        );
        assertEquals(response.status, 413);
        assertEquals(calls, 0);
        assertEquals(pulls <= 18, true);
        assertEquals(cancelled, true);
      });
    }
  }

  it("submits a tool result through the public resume handler", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    const pending = sessionManager.waitForSignal("run_1", "tool_1");

    const handler = createAgUiResumeHandler({
      sessionManager,
      authorizeRunControl: allowRunControl,
    });
    const response = await handler(
      new Request("https://example.com/api/runs/run_1/resume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "tool_result",
          toolCallId: "tool_1",
          result: { ok: true },
        }),
      }),
    );

    assertEquals(response.status, 200);
    assertEquals(await response.json(), { accepted: true });
    assertEquals(await pending, { result: { ok: true }, isError: false });
  });

  it("preserves the resume body when authorization consumes its request", async () => {
    const sessionManager = new RunResumeSessionManager<{ result: unknown; isError: boolean }>();
    sessionManager.startRun({ runId: "run_body", threadId: "thread" });
    const pending = sessionManager.waitForSignal("run_body", "tool_body").catch(() => undefined);
    const payload = { type: "tool_result", toolCallId: "tool_body", result: { text: "retained" } };
    const handler = createAgUiResumeHandler({
      sessionManager,
      authorizeRunControl: async ({ request }) => {
        assertEquals(await request.json(), payload);
        return true;
      },
    });
    try {
      const response = await handler(
        new Request("https://example.test/api/runs/run_body/resume", {
          method: "POST",
          body: JSON.stringify(payload),
        }),
      );
      assertEquals(response.status, 200);
      assertEquals(await pending, { result: { text: "retained" }, isError: false });
    } finally {
      sessionManager.reset();
      await pending;
    }
  });

  for (const customResolver of [false, true]) {
    it(`cancels oversized upload sources when clones are unread (custom resolver=${customResolver})`, async () => {
      const sessionManager = new RunResumeSessionManager<{ result: unknown; isError: boolean }>();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(AG_UI_MAX_REQUEST_BODY_BYTES + 1));
        },
        cancel() {
          cancelled = true;
        },
      });
      const handler = createAgUiResumeHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
        ...(customResolver ? { resolveRunId: () => "run_large" } : {}),
      });
      const init = { method: "POST", body, duplex: "half" };
      const response = await handler(
        new Request("https://example.test/api/runs/run_large/resume", init),
      );
      assertEquals(response.status, 413);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEquals(cancelled, true);
    });
  }

  it("cancels a waiting run through the public cancel handler", async () => {
    const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    const pending = sessionManager.waitForSignal("run_1", "tool_1");

    const handler = createAgUiCancelHandler({
      sessionManager,
      authorizeRunControl: allowRunControl,
    });
    const response = await handler(
      new Request("https://example.com/api/runs/run_1", {
        method: "DELETE",
      }),
    );

    assertEquals(response.status, 202);
    assertEquals(await response.json(), { accepted: true });
    assertEquals(
      sessionManager.getRunStatus("run_1"),
      null,
      "the cancelled run must no longer be active",
    );
    await assertRejects(
      () => pending,
      RunCancelledError,
      undefined,
      "the cancel handler must reject the parked waiter",
    );
  });

  it("withholds infrastructure headers from run-id resolvers", async () => {
    const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    void sessionManager.waitForSignal("run_1", "tool_1").catch(() => undefined);

    const handler = createAgUiCancelHandler({
      authorizeRunControl: allowRunControl,
      sessionManager,
      resolveRunId: ({ request, requestOrCtx }) => {
        assertEquals(requestOrCtx, request);
        assertEquals(request.headers.get("authorization"), "Bearer public-user");
        assertEquals(request.headers.get("cookie"), "session=public");
        assertEquals(request.headers.get("x-token"), null);
        assertEquals(request.headers.get("x-project-id"), null);
        assertEquals(request.headers.get("x-forwarded-host"), null);
        return "run_1";
      },
    });
    const response = await handler(
      new Request("https://example.com/api/runs/ignored", {
        method: "DELETE",
        headers: {
          Authorization: "Bearer public-user",
          Cookie: "session=public",
          "x-token": "host-secret",
          "x-project-id": "infrastructure-project",
          "x-forwarded-host": "trusted-proxy.example",
        },
      }),
    );

    assertEquals(response.status, 202);
  });

  for (const operation of ["resume", "cancel"] as const) {
    it(`withholds infrastructure headers from ${operation} authorizers on denial`, async () => {
      const sessionManager = new RunResumeSessionManager<{ result: unknown; isError: boolean }>();
      let observed: Record<string, string | null> | undefined;
      const createHandler = operation === "resume"
        ? createAgUiResumeHandler
        : createAgUiCancelHandler;
      const handler = createHandler({
        sessionManager,
        authorizeRunControl: ({ request }) => {
          observed = {
            authorization: request.headers.get("authorization"),
            token: request.headers.get("x-token"),
            project: request.headers.get("x-project-id"),
            proxy: request.headers.get("x-forwarded-host"),
          };
          return false;
        },
      });
      const response = await handler(
        new Request(
          `https://example.test/api/runs/run_private${operation === "resume" ? "/resume" : ""}`,
          {
            method: operation === "resume" ? "POST" : "DELETE",
            headers: {
              Authorization: "Bearer public-user",
              "x-token": "synthetic-host-secret",
              "x-project-id": "private-project",
              "x-forwarded-host": "private-proxy",
            },
          },
        ),
      );
      assertEquals(response.status, 403);
      assertEquals(observed, {
        authorization: "Bearer public-user",
        token: null,
        project: null,
        proxy: null,
      });
    });
  }

  it("accepts a request wrapper and returns 410 for inactive runs", async () => {
    const handler = createAgUiResumeHandler({
      authorizeRunControl: allowRunControl,
      sessionManager: new RunResumeSessionManager<{ result: unknown; isError: boolean }>(),
    });

    const response = await handler({
      request: new Request("https://example.com/api/runs/run_1/resume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "tool_result",
          toolCallId: "tool_1",
          result: { ok: true },
        }),
      }),
    });

    assertEquals(response.status, 410);
    assertEquals(await response.json(), { error: "RUN_NOT_ACTIVE" });
  });

  it("returns 404 when the route does not include a run id", async () => {
    const handler = createAgUiResumeHandler({
      authorizeRunControl: allowRunControl,
      sessionManager: new RunResumeSessionManager<{ result: unknown; isError: boolean }>(),
    });

    const response = await handler(
      new Request("https://example.com/api/ag-ui/resume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "tool_result",
          toolCallId: "tool_1",
          result: { ok: true },
        }),
      }),
    );

    assertEquals(response.status, 404);
    assertEquals(await response.json(), { error: "Run not found" });
  });

  it("returns 400 for malformed resume payloads", async () => {
    const handler = createAgUiResumeHandler({
      authorizeRunControl: allowRunControl,
      sessionManager: new RunResumeSessionManager<{ result: unknown; isError: boolean }>(),
    });

    const response = await handler(
      new Request("https://example.com/api/runs/run_1/resume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "tool_result",
        }),
      }),
    );

    assertEquals(response.status, 400);
    const payload = await response.json();
    assertExists(payload);
    assertEquals(payload.error, "Invalid AG-UI resume request");
  });

  it("returns 409 for conflicting duplicate tool results", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>({
      getConflictKey: (value) => JSON.stringify(value),
    });
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    const pending = sessionManager.waitForSignal("run_1", "tool_1");
    sessionManager.submitSignal("run_1", {
      waitKey: "tool_1",
      value: { result: { ok: true }, isError: false },
    });
    await pending;

    const handler = createAgUiResumeHandler({
      sessionManager,
      authorizeRunControl: allowRunControl,
    });
    const response = await handler(
      new Request("https://example.com/api/runs/run_1/resume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "tool_result",
          toolCallId: "tool_1",
          result: { ok: false },
        }),
      }),
    );

    assertEquals(response.status, 409);
    assertEquals(await response.json(), { error: "TOOL_RESULT_CONFLICT" });
  });

  it("returns 409 when a tool result arrives for a wait that is not pending", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
    const pending = sessionManager.waitForSignal("run_1", "tool_1").catch(() => undefined);

    const handler = createAgUiResumeHandler({
      sessionManager,
      authorizeRunControl: allowRunControl,
    });
    const response = await handler(
      new Request("https://example.com/api/runs/run_1/resume", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "tool_result",
          toolCallId: "tool_2",
          result: { ok: true },
        }),
      }),
    );

    assertEquals(
      response.status,
      409,
      "a result for a wait that is not pending must conflict, not fall through to 500",
    );
    assertEquals(
      await response.json(),
      { error: "TOOL_RESULT_NOT_WAITING" },
      "the not-waiting conflict must use the documented error code",
    );

    sessionManager.cancelRun("run_1");
    await pending;
  });

  it("returns a positive stop receipt only after detached producer settlement", async () => {
    let settled = false;
    const handler = createAgUiCancelHandler({
      authorizeRunControl: allowRunControl,
      sessionManager: new RunResumeSessionManager<{ ok: boolean }>(),
      hasSettledExecution: () => settled,
      hasPendingExecution: () => !settled,
    });
    const send = () =>
      handler(
        new Request("https://example.com/api/runs/run_stop?confirm_stopped=true", {
          method: "DELETE",
        }),
      );
    assertEquals(await (await send()).json(), { accepted: true, stopped: false });
    const missing = createAgUiCancelHandler({
      authorizeRunControl: allowRunControl,
      sessionManager: new RunResumeSessionManager<{ ok: boolean }>(),
    });
    assertEquals(
      (await missing(
        new Request("https://example.com/api/runs/missing?confirm_stopped=true", {
          method: "DELETE",
        }),
      )).status,
      204,
    );
    settled = true;
    assertEquals(await (await send()).json(), { accepted: true, stopped: true });
  });

  it("returns 204 when cancelling an already inactive run", async () => {
    const handler = createAgUiCancelHandler({
      authorizeRunControl: allowRunControl,
      sessionManager: new RunResumeSessionManager<{ ok: boolean }>(),
    });

    const response = await handler(
      new Request("https://example.com/api/runs/run_1", {
        method: "DELETE",
      }),
    );

    assertEquals(response.status, 204);
    assertEquals(await response.text(), "");
  });

  for (
    const parkReason of ["integration_auth_park", "form_input_park", "delegated_approval_park"]
  ) {
    /**
     * An integration-auth park cancels the runtime turn, then resumes the same run
     * once the integration is connected. The ordinary cancel keeps a tombstone so a
     * delayed start of a cancelled run is refused; kept for a park, that tombstone
     * refuses the resume start instead.
     */
    it("keeps a run startable after a cancellation for an integration-auth park", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
      });

      const response = await handler(
        new Request(`https://example.com/api/runs/run_1?reason=${parkReason}`, {
          method: "DELETE",
        }),
      );

      assertEquals(response.status, 202);
      assertEquals(sessionManager.getRunStatus("run_1"), null);
      assertExists(
        sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() }),
        "the resume start must not be refused as a delayed start",
      );
    });

    it("does not remember a park cancellation for a run that is not active", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
      });

      const response = await handler(
        new Request(`https://example.com/api/runs/run_1?reason=${parkReason}`, {
          method: "DELETE",
        }),
      );

      assertEquals(response.status, 204);
      assertExists(sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() }));
    });

    it("still refuses a delayed start after an ordinary cancellation", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
      });

      const response = await handler(
        new Request("https://example.com/api/runs/run_1", { method: "DELETE" }),
      );

      assertEquals(response.status, 202);
      let refused: unknown;
      try {
        sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
      } catch (error) {
        refused = error;
      }
      assertEquals(refused instanceof RunCancelledError, true);
    });

    it("leaves a resumed run running when a park cancellation for an earlier generation arrives late", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      sessionManager.startRun({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        startedFromEventId: 30,
      });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
      });

      const response = await handler(
        new Request(
          `https://example.com/api/runs/run_1?reason=${parkReason}&parked_after_event_id=20`,
          { method: "DELETE" },
        ),
      );

      assertEquals(response.status, 204);
      assertEquals(sessionManager.getRunStatus("run_1"), "running");
    });

    it("cancels the parked generation named by a park cancellation", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      sessionManager.startRun({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        startedFromEventId: 10,
      });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
      });

      const response = await handler(
        new Request(
          `https://example.com/api/runs/run_1?reason=${parkReason}&parked_after_event_id=20`,
          { method: "DELETE" },
        ),
      );

      assertEquals(response.status, 202);
      assertEquals(sessionManager.getRunStatus("run_1"), null);
    });

    it("refuses a delayed start of the parked generation after a park cancellation finds no session", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
      });

      const response = await handler(
        new Request(
          `https://example.com/api/runs/run_1?reason=${parkReason}&parked_after_event_id=20`,
          { method: "DELETE" },
        ),
      );

      assertEquals(response.status, 204);
      let refused: unknown;
      try {
        sessionManager.startRun({
          runId: "run_1",
          threadId: crypto.randomUUID(),
          startedFromEventId: 10,
        });
      } catch (error) {
        refused = error;
      }
      assertEquals(refused instanceof RunCancelledError, true);
      assertExists(
        sessionManager.startRun({
          runId: "run_1",
          threadId: crypto.randomUUID(),
          startedFromEventId: 20,
        }),
        "the resume start must not be refused",
      );
    });

    /**
     * The park reason arrives in the request, so it only changes what an
     * authorized cancellation remembers. Without authority for the run the cancel
     * is refused outright and the run keeps running.
     */
    it("refuses a park cancellation without authority for the run", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: () => false,
      });

      const response = await handler(
        new Request(`https://example.com/api/runs/run_1?reason=${parkReason}`, {
          method: "DELETE",
        }),
      );

      assertEquals(response.status, 403);
      assertEquals(sessionManager.getRunStatus("run_1"), "running");
    });
  }

  /**
   * An ordinary cancel can arrive after a newer start has reused the run id.
   * `started_before_event_id` names the generation the caller means, so the
   * cancel stops and refuses only starts dispatched before that event.
   */
  describe("fenced cancellation", () => {
    const fencedCancel = (
      handler: (request: Request) => Promise<Response>,
      query = "started_before_event_id=20",
    ) =>
      handler(
        new Request(`https://example.com/api/runs/run_1?${query}`, { method: "DELETE" }),
      );
    const startRefused = (
      sessionManager: RunResumeSessionManager<{ ok: boolean }>,
      startedFromEventId: number | undefined,
    ): boolean => {
      try {
        sessionManager.startRun({
          runId: "run_1",
          threadId: crypto.randomUUID(),
          ...(startedFromEventId !== undefined ? { startedFromEventId } : {}),
        });
        return false;
      } catch (error) {
        if (error instanceof RunCancelledError) return true;
        throw error;
      }
    };

    it("leaves a newer start running and startable when a cancel for an earlier generation arrives late", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      const signal = sessionManager.startRun({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        startedFromEventId: 30,
      });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
      });

      const response = await fencedCancel(handler);

      assertEquals(response.status, 204);
      assertEquals(signal.aborted, false);
      assertEquals(sessionManager.getRunStatus("run_1"), "running");
      sessionManager.completeRun("run_1", signal);
      assertEquals(startRefused(sessionManager, 35), false, "a newer start stays startable");
    });

    it("stops the earlier generation and refuses only its delayed starts", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      const signal = sessionManager.startRun({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        startedFromEventId: 10,
      });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
      });

      const response = await fencedCancel(handler);

      assertEquals(response.status, 202);
      assertEquals(signal.aborted, true);
      assertEquals(startRefused(sessionManager, 15), true, "a delayed earlier start is refused");
      assertEquals(startRefused(sessionManager, undefined), true, "an unfenced start is refused");
      assertEquals(startRefused(sessionManager, 20), false, "a start at the fence is accepted");
    });

    it("does not let body stop confirmation borrow a newer generation receipt", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      const signal = sessionManager.startRun({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        startedFromEventId: 30,
      });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
        hasPendingExecution: () => true,
        hasSettledExecution: () => true,
      });
      const response = await handler(
        new Request(
          "https://example.com/api/runs/run_1?started_before_event_id=20",
          {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ confirmStopped: true }),
          },
        ),
      );
      assertEquals(response.status, 204);
      assertEquals(signal.aborted, false);
      assertEquals(sessionManager.getRunStatus("run_1"), "running");
      sessionManager.completeRun("run_1", signal);
    });

    it("does not report a newer start as the stopped execution", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      sessionManager.startRun({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        startedFromEventId: 30,
      });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
        hasPendingExecution: () => true,
        hasSettledExecution: () => false,
      });

      const response = await fencedCancel(
        handler,
        "started_before_event_id=20&confirm_stopped=true",
      );

      assertEquals(response.status, 204);
      assertEquals(sessionManager.getRunStatus("run_1"), "running");
    });

    it("does not report a finished newer start's receipt as the stopped execution", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      const signal = sessionManager.startRun({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        startedFromEventId: 30,
      });
      let settled = false;
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
        hasPendingExecution: () => !settled,
        hasSettledExecution: () => settled,
      });
      const query = "started_before_event_id=20&confirm_stopped=true";

      sessionManager.completeRun("run_1", signal);
      assertEquals(sessionManager.getRunStatus("run_1"), null);
      assertEquals((await fencedCancel(handler, query)).status, 204, "still settling");
      settled = true;
      assertEquals((await fencedCancel(handler, query)).status, 204, "settled");
    });

    it("does not attribute a receipt when the latest start's generation is no longer known", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>({
        maxCancellationTombstones: 1,
      });
      const signal = sessionManager.startRun({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        startedFromEventId: 30,
      });
      sessionManager.completeRun("run_1", signal);
      // Another run's start displaces the bounded record for run_1.
      sessionManager.startRun({
        runId: "run_2",
        threadId: crypto.randomUUID(),
        startedFromEventId: 5,
      });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
        hasPendingExecution: () => false,
        hasSettledExecution: () => true,
      });

      const response = await fencedCancel(
        handler,
        "started_before_event_id=20&confirm_stopped=true",
      );

      assertEquals(response.status, 204);
    });

    it("leaves a session of unknown generation running", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      const signal = sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
        hasPendingExecution: () => true,
        hasSettledExecution: () => false,
      });

      assertEquals((await fencedCancel(handler)).status, 204);
      assertEquals(
        (await fencedCancel(handler, "started_before_event_id=20&confirm_stopped=true")).status,
        204,
      );
      assertEquals(signal.aborted, false);
      assertEquals(sessionManager.getRunStatus("run_1"), "running");
    });

    it("confirms the stop of the generation the fence addresses", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      sessionManager.startRun({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        startedFromEventId: 10,
      });
      let settled = false;
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: allowRunControl,
        hasPendingExecution: () => !settled,
        hasSettledExecution: () => settled,
      });
      const query = "started_before_event_id=20&confirm_stopped=true";

      const accepted = await fencedCancel(handler, query);
      assertEquals(accepted.status, 202);
      assertEquals(await accepted.json(), { accepted: true, stopped: false });
      const settling = await fencedCancel(handler, query);
      assertEquals(await settling.json(), { accepted: true, stopped: false });
      settled = true;
      const stopped = await fencedCancel(handler, query);
      assertEquals(stopped.status, 200);
      assertEquals(await stopped.json(), { accepted: true, stopped: true });
    });

    it("refuses a malformed fence without cancelling or remembering anything", async () => {
      for (const fence of ["", "0", "-1", "1.5", "abc", "9007199254740993"]) {
        const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
        sessionManager.startRun({
          runId: "run_1",
          threadId: crypto.randomUUID(),
          startedFromEventId: 30,
        });
        const handler = createAgUiCancelHandler({
          sessionManager,
          authorizeRunControl: allowRunControl,
        });

        const response = await fencedCancel(handler, `started_before_event_id=${fence}`);

        assertEquals(response.status, 400, `fence "${fence}"`);
        assertEquals(sessionManager.getRunStatus("run_1"), "running");
        sessionManager.cancelRun("run_1");
        assertEquals(startRefused(sessionManager, 5), false, "no tombstone is remembered");
      }
    });

    it("checks authority before reading the fence", async () => {
      const sessionManager = new RunResumeSessionManager<{ ok: boolean }>();
      sessionManager.startRun({
        runId: "run_1",
        threadId: crypto.randomUUID(),
        startedFromEventId: 10,
      });
      const handler = createAgUiCancelHandler({
        sessionManager,
        authorizeRunControl: () => false,
      });

      assertEquals((await fencedCancel(handler)).status, 403);
      assertEquals((await fencedCancel(handler, "started_before_event_id=abc")).status, 403);
      assertEquals(sessionManager.getRunStatus("run_1"), "running");
    });
  });
});
