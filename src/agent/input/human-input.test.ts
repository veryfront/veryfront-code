import "#veryfront/schemas/_test-setup.ts";
import { FakeTime } from "#std/testing/time";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { RunCancelledError, RunResumeSessionManager } from "../index.ts";
import {
  executeDurableHumanInputFlow,
  getHumanInputRequestSchema,
  getHumanInputResultSchema,
  HumanInputResumeError,
  type HumanInputResumeValue,
  InvalidHumanInputResultError,
  waitForDurableHumanInputResolution,
  waitForHumanInput,
} from "./human-input.ts";

describe("agent/human-input", () => {
  it("does not submit a cancelled poll into a restarted run with the same IDs", async () => {
    const manager = new RunResumeSessionManager<HumanInputResumeValue>();
    const started = Promise.withResolvers<void>();
    const snapshot = Promise.withResolvers<null>();
    const pending = executeDurableHumanInputFlow({
      sessionManager: manager,
      runId: "restarted",
      threadId: "thread",
      toolCallId: "same-tool",
      request: getHumanInputRequestSchema().parse({
        title: "Question",
        fields: [{ type: "text", name: "answer", label: "Answer" }],
      }),
      timeoutMs: 1000,
      pollIntervalMs: 100,
      onRequest: () => ({}),
      getSnapshot: () => {
        started.resolve();
        return snapshot.promise;
      },
      resolveSnapshot: () => undefined,
    });
    const cancelled = assertRejects(() => pending, RunCancelledError);
    await started.promise;
    manager.cancelRun("restarted");
    const newSignal = manager.startRun({ runId: "restarted", threadId: "thread" });
    const resumed = manager.waitForSignal("restarted", "same-tool", newSignal);
    snapshot.resolve(null);
    await cancelled;
    const expected = { result: { submitted: true, values: { answer: "new" } }, isError: false };
    manager.submitSignal("restarted", { waitKey: "same-tool", value: expected });
    assertEquals(await resumed, expected);
    manager.completeRun("restarted", newSignal);
  });

  it("cancels the durable polling timer when its owner aborts", async () => {
    using time = new FakeTime();
    const controller = new AbortController();
    let polls = 0;
    const pending = waitForDurableHumanInputResolution({
      deadline: Date.now() + 1000,
      pollIntervalMs: 100,
      abortSignal: controller.signal,
      getSnapshot: () => {
        polls++;
        return null;
      },
      resolveSnapshot: () => undefined,
    });
    await time.tickAsync(0);
    controller.abort(new Error("Owner cancelled"));
    await assertRejects(() => pending, Error, "Owner cancelled");
    await time.tickAsync(1000);
    assertEquals(polls, 1);
  });

  it("publishes a canonical pending request and resolves submitted values", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });

    let published: unknown;

    const pending = waitForHumanInput({
      sessionManager,
      runId: "run_1",
      toolCallId: "tool_1",
      // deno-lint-ignore no-explicit-any -- field literal omits optional keys
      request: {
        title: "Repository details",
        fields: [
          {
            type: "text",
            name: "repo",
            label: "Repository",
            required: true,
          },
        ],
      } as any,
      onRequest: (value) => {
        published = value;
      },
    });
    await Promise.resolve();

    const submitOutcome = sessionManager.submitSignal("run_1", {
      waitKey: "tool_1",
      value: {
        result: {
          submitted: true,
          values: {
            repo: "veryfront",
          },
        },
        isError: false,
      },
    });

    assertEquals(submitOutcome, { accepted: true });
    // Cast through `unknown` so assertEquals doesn't enforce the contract DSL's
    // strict key-present optional shape on the expected literal. The published
    // value is asserted raw: re-parsing it here would re-apply the very
    // defaults the publish step is supposed to have applied.
    assertEquals(published as unknown, {
      runId: "run_1",
      toolCallId: "tool_1",
      request: {
        title: "Repository details",
        fields: [
          {
            type: "text",
            name: "repo",
            label: "Repository",
            required: true,
            secret: false,
          },
        ],
        submitLabel: "Submit",
      },
    }, "pending request must be published in canonical schema form with defaults applied");
    assertEquals(getHumanInputResultSchema().parse(await pending) as unknown, {
      submitted: true,
      values: {
        repo: "veryfront",
      },
    });
  });

  it("rejects an invalid human input request before publishing", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });

    let onRequestFired = false;

    await assertRejects(() =>
      waitForHumanInput({
        sessionManager,
        runId: "run_1",
        toolCallId: "tool_1",
        // deno-lint-ignore no-explicit-any -- deliberately invalid request literal
        request: { title: "", fields: [] } as any,
        onRequest: () => {
          onRequestFired = true;
        },
      })
    );

    assertEquals(onRequestFired, false, "an invalid request must never reach the host");

    sessionManager.cancelRun("run_1");
  });

  it("rejects malformed resumed values with a stable public error", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });

    const pending = waitForHumanInput({
      sessionManager,
      runId: "run_1",
      toolCallId: "tool_1",
      // deno-lint-ignore no-explicit-any -- field literal omits optional keys
      // (contract DSL InferShape limitation: optional fields type as required-key,
      // T | undefined value; cast to satisfy the boundary).
      request: {
        title: "Repository details",
        fields: [{ type: "text", name: "repo", label: "Repository" }],
      } as any,
    });
    await Promise.resolve();

    sessionManager.submitSignal("run_1", {
      waitKey: "tool_1",
      value: {
        result: { invalid: true },
        isError: false,
      },
    });

    await assertRejects(
      () => pending,
      InvalidHumanInputResultError,
      "Invalid human input resume payload",
    );
  });

  it("surfaces explicit resume errors from the host seam", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });

    const pending = waitForHumanInput({
      sessionManager,
      runId: "run_1",
      toolCallId: "tool_1",
      // deno-lint-ignore no-explicit-any
      request: {
        title: "Repository details",
        fields: [{ type: "text", name: "repo", label: "Repository" }],
      } as any,
    });
    await Promise.resolve();

    sessionManager.submitSignal("run_1", {
      waitKey: "tool_1",
      value: {
        result: "input request expired",
        isError: true,
      },
    });

    await assertRejects(() => pending, HumanInputResumeError, "input request expired");
  });

  it("propagates run cancellation while waiting for input", async () => {
    const sessionManager = new RunResumeSessionManager<{
      result: unknown;
      isError: boolean;
    }>();
    sessionManager.startRun({ runId: "run_1", threadId: crypto.randomUUID() });

    const pending = waitForHumanInput({
      sessionManager,
      runId: "run_1",
      toolCallId: "tool_1",
      // deno-lint-ignore no-explicit-any
      request: {
        title: "Repository details",
        fields: [{ type: "text", name: "repo", label: "Repository" }],
      } as any,
    });
    await Promise.resolve();

    sessionManager.cancelRun("run_1");

    await assertRejects(() => pending, RunCancelledError);
  });

  it("bridges a durable request snapshot into the local human input wait", async () => {
    type CreatedReq = {
      id: string;
      request: { request: { title: string } };
    };
    type Snapshot = { id: string; status: string; values: Record<string, unknown> };
    const sessionManager = new RunResumeSessionManager<HumanInputResumeValue>();
    // deno-lint-ignore no-explicit-any -- field literal omits optional keys
    // (see contract DSL InferShape limitation; cast to satisfy boundary).
    const result = await executeDurableHumanInputFlow<CreatedReq, Snapshot>({
      sessionManager,
      runId: "run_1",
      threadId: crypto.randomUUID(),
      toolCallId: "tool_1",
      request: {
        title: "Repository details",
        fields: [{ type: "text", name: "repo", label: "Repository" }] as any,
      } as any,
      timeoutMs: 100,
      pollIntervalMs: 1,
      onRequest: (request): CreatedReq => ({
        id: "input_request_1",
        // deno-lint-ignore no-explicit-any -- runtime shape from schema
        request: request as any,
      }),
      getSnapshot: (createdRequest): Snapshot => ({
        id: createdRequest.id,
        status: "submitted",
        values: {
          repo: createdRequest.request.request.title,
        },
      }),
      resolveSnapshot: (snapshot) =>
        snapshot.status === "submitted"
          ? {
            submitted: true,
            // deno-lint-ignore no-explicit-any -- HumanInputResultSchema accepts loose values
            values: snapshot.values as any,
          }
          : undefined,
    });

    assertEquals(result.createdRequest.id, "input_request_1");
    assertEquals(result.result, {
      submitted: true,
      values: {
        repo: "Repository details",
      },
    });
    assertEquals(
      sessionManager.getRunStatus("run_1"),
      null,
      "a completed durable flow finalizes its run session instead of leaking it against the concurrency cap",
    );
  });

  it("surfaces durable request timeout as a human input resume error", async () => {
    type CreatedReq = { id: string };
    type Snapshot = { id: string; status: string };
    const sessionManager = new RunResumeSessionManager<HumanInputResumeValue>();
    await assertRejects(
      () =>
        executeDurableHumanInputFlow<CreatedReq, Snapshot>({
          sessionManager,
          runId: "run_1",
          threadId: crypto.randomUUID(),
          toolCallId: "tool_1",
          // deno-lint-ignore no-explicit-any -- field literal omits optional keys
          request: {
            title: "Repository details",
            fields: [{ type: "text", name: "repo", label: "Repository" }] as any,
          } as any,
          timeoutMs: 0,
          pollIntervalMs: 1,
          onRequest: (): CreatedReq => ({
            id: "input_request_1",
          }),
          getSnapshot: (createdRequest): Snapshot => ({
            id: createdRequest.id,
            status: "open",
          }),
          resolveSnapshot: () => undefined,
        }),
      HumanInputResumeError,
      "Timed out while waiting for durable human input resolution",
    );
    assertEquals(
      sessionManager.getRunStatus("run_1"),
      null,
      "a failed durable flow finalizes its run session too",
    );
  });

  it("polls durable human input snapshots until a resolution is available", async () => {
    using time = new FakeTime();
    const snapshots: Array<{
      status: "open" | "submitted" | "expired";
      values: Record<string, string | number | boolean | null>;
    }> = [
      { status: "open", values: {} },
      { status: "submitted", values: { repo: "veryfront" } },
    ];

    const pending = waitForDurableHumanInputResolution({
      deadline: Date.now() + 100,
      pollIntervalMs: 1,
      getSnapshot: () => snapshots.shift() ?? { status: "expired" as const, values: {} },
      resolveSnapshot: (snapshot) =>
        snapshot.status === "submitted"
          ? {
            submitted: true as const,
            values: snapshot.values,
          }
          : undefined,
    });

    await time.runMicrotasks();
    assertEquals(snapshots.length, 1, "the open snapshot must wait for the polling interval");
    await time.tickAsync(1);
    const result = await pending;
    assertEquals(snapshots.length, 0, "the next poll must consume the submitted snapshot");
    assertEquals(result, {
      submitted: true,
      values: {
        repo: "veryfront",
      },
    });
  });
});
