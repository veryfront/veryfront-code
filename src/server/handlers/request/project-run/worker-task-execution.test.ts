import { assertEquals, assertRejects, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import { WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import { createCtx } from "../internal-agent-run.test-helpers.ts";
import { executeWorkerTaskRun, type WorkerTaskRunOptions } from "./worker-task-execution.ts";

function run(error: Error, signal = new AbortController().signal) {
  const options: WorkerTaskRunOptions = {
    request: { kind: "task", target: "task:import", runId: "run", projectId: "project" },
    taskId: "import",
    ctx: createCtx(),
    signal,
    discover: () => Promise.reject(error),
    runChild: () => {
      throw new Error("unexpected child");
    },
  };
  return executeWorkerTaskRun(options);
}

describe("worker task discovery failures", () => {
  it("marks capacity failures retryable before a task starts", async () => {
    const cause = new WorkerPoolLimitError("pool_capacity", "busy");
    const result = await run(new DiscoveryUnavailableError("unavailable", { cause }));
    assertEquals(result?.success, false);
    assertEquals(result?.retryable, true);
    assertEquals(result?.error, "busy");
  });

  it("propagates ordinary failures and gives cancellation priority over overload", async () => {
    const failure = new Error("invalid module");
    assertStrictEquals(await assertRejects(() => run(failure)), failure);
    const reason = new Error("cancelled");
    assertStrictEquals(
      await assertRejects(() =>
        run(new WorkerPoolLimitError("pool_capacity", "busy"), AbortSignal.abort(reason))
      ),
      reason,
    );
  });
});
