import "#veryfront/schemas/_test-setup.ts";
import { FakeTime } from "#std/testing/time";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getWorkerPool, WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import type { WorkflowCallOptions } from "#veryfront/workflow/isolation/host-definition.ts";
import type { WorkflowCallRequest } from "#veryfront/workflow/isolation/protocol.ts";
import type { ProjectWorkOptions } from "../../request/api/project-work-runner.ts";
import { createWorkflowSend, wasCallNeverStarted } from "./worker-workflow-execution.ts";

const MINUTE = 60_000;
const request = {} as WorkflowCallRequest;

/** `AbortSignal.timeout` with a timer that fake time controls in every runtime. */
function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

/** Calls of one project whose work ends when the test says so. */
function createProject() {
  const started: Array<{ options: ProjectWorkOptions; end: (value: unknown) => void }> = [];
  const send = createWorkflowSend(crypto.randomUUID(), {
    exportName: "flow",
    run: (_input, options) => new Promise((resolve) => started.push({ options, end: resolve })),
  }, timeoutSignal);
  const share = Math.floor(getWorkerPool().getLimits().maxActiveRequestsPerProject / 2);
  const fill = () =>
    Array.from(
      { length: share },
      () => send(request, { call: "tool", signal: new AbortController().signal }),
    );
  return { started, send, share, fill };
}

describe("a call of a workflow function", () => {
  it("has its full time after it waited for its turn", async () => {
    using time = new FakeTime();
    const { started, send, share, fill } = createProject();
    const calls = fill();
    const check = send(request, { call: "value" });
    await time.tickAsync(3 * MINUTE);
    assertEquals(started.length, share);

    started[0]!.end("first");
    assertEquals(await calls[0], "first");
    await time.runMicrotasks();
    assertEquals(started.length, share + 1);
    const { options, end } = started.at(-1)!;
    assertEquals([options.timeoutMs, options.signal], [MINUTE, undefined]);
    end("checked");
    assertEquals(await check, "checked");
    for (const work of started) work.end(undefined);
    await Promise.all(calls);
  });

  it("reports a check that never got its turn as not started", async () => {
    using time = new FakeTime();
    const { started, send, share, fill } = createProject();
    const calls = fill();
    const check = send(request, { call: "value" }).then(() => undefined, (error) => error);
    await time.tickAsync(6 * MINUTE);
    const error = await check;
    assertStringIncludes(error.message, "did not start");
    assertEquals([wasCallNeverStarted(error), started.length], [true, share]);
    for (const work of started) work.end(undefined);
    await Promise.all(calls);
  });

  it("limits the code at the end of a run like the run itself", async () => {
    using time = new FakeTime();
    const { started, send } = createProject();
    const ends = (["completion", "failure"] as const).map((call) => send(request, { call }));
    await time.runMicrotasks();
    for (const { options, end } of started) {
      assertEquals(options.timeoutMs > 60 * MINUTE, true);
      end(undefined);
    }
    await Promise.all(ends);
    assertEquals(started.length, 2);
  });

  it("of a run waits for a busy server as long as the run lasts", async () => {
    using time = new FakeTime();
    let busy = true;
    const send = createWorkflowSend("project", {
      exportName: "flow",
      run: () =>
        busy
          ? Promise.reject(new WorkerPoolLimitError("project_thread_limit", "busy"))
          : Promise.resolve("done"),
    });
    const answer = send(request, { call: "tool", signal: new AbortController().signal });
    await time.tickAsync(30 * MINUTE);
    busy = false;
    await time.tickAsync(MINUTE);
    assertEquals(await answer, "done");
  });

  it("is sent again only when the pool refused it before it started", async () => {
    using time = new FakeTime();
    const lost = new Error("lost");
    for (
      const { errors, sent } of [
        { errors: [new WorkerPoolLimitError("queue_timeout", "busy"), lost], sent: 2 },
        { errors: [lost], sent: 1 },
      ]
    ) {
      let calls = 0;
      const send = createWorkflowSend("project", {
        exportName: "flow",
        run: () => Promise.reject(errors[calls++]),
      });
      const options: WorkflowCallOptions = { call: "tool", signal: new AbortController().signal };
      const failed = assertRejects(() => send(request, options), Error, "lost");
      await time.tickAsync(MINUTE);
      const error = await failed;
      assertEquals([calls, wasCallNeverStarted(error)], [sent, false]);
    }
  });
});
