import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { DiscoveryResult } from "#veryfront/discovery";
import { datasets, evalTool, metrics, runEval } from "#veryfront/eval";
import { runTask } from "#veryfront/task/runner.ts";
import type { HandlerContext } from "../../types.ts";
import type { ProjectRunExecuteRequest } from "./contract.ts";
import { type EvalReportUploadInput, executeEvalTaskRun } from "./eval-execution.ts";

const definition = evalTool({
  id: "echo-check",
  target: "tool:echo",
  dataset: datasets.inline([{ id: "one", input: { text: "Paris" } }]),
  metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
});

async function execute(config: Record<string, unknown>) {
  const uploads: EvalReportUploadInput[] = [];
  const request: ProjectRunExecuteRequest = {
    runId: "run-1",
    kind: "task",
    target: "task:eval",
    projectId: "project-1",
    config,
  };
  const echo = { id: "echo", execute: (input: { text: string }) => Promise.resolve(input.text) };
  const response = await executeEvalTaskRun(
    request,
    { projectDir: "/project", adapter: { fs: {} } } as unknown as HandlerContext,
    new Request("http://localhost/run"),
    new AbortController().signal,
    {
      runTask: (options) => runTask(options),
      runEval,
      findEvalById: (id) =>
        Promise.resolve(
          id === "echo-check"
            ? { id, name: id, filePath: "evals/echo.ts", definition } as never
            : null,
        ),
      createEvalAgentAdapter: () => () => Promise.reject(new Error("no agent runs")),
      uploadEvalReport: (input) => {
        uploads.push(input);
        return Promise.resolve(input.reportPath);
      },
      ensureProjectDiscovery: () =>
        Promise.resolve({ tools: new Map([["echo", echo]]) } as unknown as DiscoveryResult),
      now: () => 0,
    },
  );
  return { response, uploads };
}

describe("server/handlers/request/project-run/eval-execution", () => {
  it("runs an eval of a project tool and stores its report", async () => {
    const { response, uploads } = await execute({ eval_id: "echo-check" });
    assertEquals([response.success, response.error], [true, undefined]);
    assertEquals(uploads.map((upload) => upload.report.records[0]?.output), ["Paris"]);
  });

  it("asks for the eval to run when none is named", async () => {
    const { response, uploads } = await execute({});
    assertEquals(response.error, "task:eval requires config.eval_id");
    assertEquals(uploads, []);
  });
});
