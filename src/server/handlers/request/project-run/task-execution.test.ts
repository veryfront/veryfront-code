import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { DiscoveryResult } from "#veryfront/discovery";
import { runTask } from "#veryfront/task/runner.ts";
import type { HandlerContext } from "../../types.ts";
import type { ProjectRunExecuteRequest } from "./contract.ts";
import { executeDiscoveredTaskRun, executeTaskRun } from "./task-execution.ts";

const request: ProjectRunExecuteRequest = {
  runId: "run-1",
  kind: "task",
  target: "task:sync",
  projectId: "project-1",
  input: { count: 2 },
};

function execute(run: (input: unknown) => unknown, steps: string[]) {
  const tasks = new Map([["sync", {
    name: "Sync",
    run: (context: { input: unknown }) => {
      steps.push("run");
      return run(context.input);
    },
  }]]);
  return executeDiscoveredTaskRun({
    request,
    ctx: {} as HandlerContext,
    signal: new AbortController().signal,
    deps: {
      runTask: (options) => runTask(options),
      ensureProjectDiscovery: () => Promise.resolve({ tasks } as unknown as DiscoveryResult),
    },
    runChild: () => Promise.reject(new Error("no child runs")),
    lifecycle: {
      started: () => Promise.resolve(void steps.push("started")),
      finished: (success) => Promise.resolve(void steps.push(`finished:${success}`)),
    },
  });
}

describe("server/handlers/request/project-run/task-execution", () => {
  it("records the start and end of a task around its code", async () => {
    const steps: string[] = [];
    const response = await execute((input) => ({ got: input }), steps);
    assertEquals(response.success, true);
    assertEquals(response.result, { got: { count: 2 } });
    assertEquals(steps, ["started", "run", "finished:true"]);
  });

  it("records a task that throws as a failed step", async () => {
    const steps: string[] = [];
    const response = await execute(() => {
      throw new Error("broken");
    }, steps);
    assertEquals(response.success, false);
    assertEquals(steps, ["started", "run", "finished:false"]);
  });

  it("reports a run past its deadline without starting it", async () => {
    let started = false;
    const response = await executeTaskRun(
      { ...request, deadlineAt: new Date(1_000).toISOString() },
      () => {
        started = true;
        return Promise.resolve({ success: true });
      },
      { now: () => 2_000, setTimer: () => 0, clearTimer: () => {} } as never,
    );
    assertEquals(response.error_code, "RUN_TIMEOUT");
    assertEquals(started, false);
  });
});
