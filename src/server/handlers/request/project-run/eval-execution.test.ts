import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import type { DiscoveryResult } from "#veryfront/discovery";
import { datasets, evalAgent, evalTool, metrics, runEval } from "#veryfront/eval";
import type { AgentServiceEvalAdapterConfig } from "#veryfront/eval/agent-service.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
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

async function execute(config: Record<string, unknown>, context: Partial<HandlerContext> = {}) {
  const calls: ToolExecutionContext[] = [];
  const uploads: EvalReportUploadInput[] = [];
  const request: ProjectRunExecuteRequest = {
    runId: "run-1",
    kind: "task",
    target: "task:eval",
    projectId: "project-1",
    config,
  };
  const echo = {
    id: "echo",
    execute: (input: { text: string }, context: ToolExecutionContext) => {
      calls.push(context);
      return Promise.resolve(input.text);
    },
  };
  const response = await executeEvalTaskRun(
    request,
    { projectDir: "/project", adapter: { fs: {} }, ...context } as unknown as HandlerContext,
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
  return { response, uploads, calls };
}

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const ENVIRONMENT_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_LABEL = "10dgnsxljlxoxc3rmyv4e8snl";
const ENVIRONMENT_LABEL = "20qxblv736i61189qvfxepzj6";
const OTHER_LABEL = "314dzessmr2n4qcrus0qf76er";

const agentDefinition = evalAgent({
  id: "agent-check",
  target: "agent:researcher",
  dataset: datasets.inline([{ id: "one", input: "France capital?" }]),
  metrics: [metrics.answer.contains({ text: "Paris" }).gate()],
});

/** Run an agent eval against an AG-UI endpoint and return the adapter config it got. */
async function agentAdapterConfig(
  endpoint: string,
  target: Pick<ProjectRunExecuteRequest, "runtimeTargetKind" | "runtimeTargetEnvironmentId"> = {
    runtimeTargetKind: "environment",
    runtimeTargetEnvironmentId: ENVIRONMENT_ID,
  },
  context: Partial<HandlerContext> = {},
): Promise<AgentServiceEvalAdapterConfig> {
  let received: AgentServiceEvalAdapterConfig | undefined;
  const request: ProjectRunExecuteRequest = {
    runId: "run-1",
    canonicalRunId: "88888888-8888-4888-8888-888888888888",
    kind: "task",
    target: "task:eval",
    projectId: PROJECT_ID,
    runtimeAgUiEndpoint: endpoint,
    ...target,
    config: { eval_id: "agent-check" },
  };
  const response = await withEnv(
    { VERYFRONT_API_BASE_URL: "https://api.example.test/", PORT: "4311" },
    () =>
      executeEvalTaskRun(
        request,
        {
          projectDir: "/project",
          adapter: { fs: {} },
          projectSlug: "demo-project",
          proxyToken: "runtime-token",
          ...context,
        } as unknown as HandlerContext,
        new Request("http://localhost/run"),
        new AbortController().signal,
        {
          runTask: (options) => runTask(options),
          runEval,
          findEvalById: (id) =>
            Promise.resolve(
              id === "agent-check"
                ? { id, name: id, filePath: "evals/agent.ts", definition: agentDefinition } as never
                : null,
            ),
          createEvalAgentAdapter: (config) => {
            received = config;
            return () => Promise.resolve({ text: "Paris" });
          },
          uploadEvalReport: (input) => Promise.resolve(input.reportPath),
          ensureProjectDiscovery: () => Promise.resolve({ tools: new Map() } as never),
          now: () => 0,
        },
      ),
  );
  assertEquals(response.error, undefined);
  return received!;
}

function managedShape(config: AgentServiceEvalAdapterConfig) {
  return {
    endpoint: config.endpoint,
    forwardedHost: config.forwardedHost,
    environment: config.environment,
    durableFetch: config.fetch !== undefined,
  };
}

describe("server/handlers/request/project-run/eval-execution", () => {
  it("runs an eval of a project tool and stores its report", async () => {
    const { response, uploads } = await execute({ eval_id: "echo-check" });
    assertEquals([response.success, response.error], [true, undefined]);
    assertEquals(uploads.map((upload) => upload.report.records[0]?.output), ["Paris"]);
  });

  it("preserves the selected preview branch and named environment for tool calls", async () => {
    const { response, calls } = await execute({ eval_id: "echo-check" }, {
      projectSlug: "fixture-project",
      branchName: "feature-tools",
      environmentName: "Development",
      resolvedEnvironment: "preview",
    });
    assertEquals(response.success, true);
    assertEquals(
      calls.map((
        { projectId, projectSlug, branch, environmentName, productionMode, releaseId },
      ) => ({ projectId, projectSlug, branch, environmentName, productionMode, releaseId })),
      [{
        projectId: "project-1",
        projectSlug: "fixture-project",
        branch: "feature-tools",
        environmentName: "Development",
        productionMode: false,
        releaseId: undefined,
      }],
    );
  });

  it("preserves release-backed tool execution context", async () => {
    const { response, calls } = await execute({ eval_id: "echo-check" }, {
      environmentName: "Production",
      resolvedEnvironment: "production",
      releaseId: "release-1",
    });
    assertEquals(response.success, true);
    assertEquals(
      calls.map(({ environmentName, productionMode, releaseId }) => ({
        environmentName,
        productionMode,
        releaseId,
      })),
      [{
        environmentName: "Production",
        productionMode: true,
        releaseId: "release-1",
      }],
    );
  });

  it("asks for the eval to run when none is named", async () => {
    const { response, uploads } = await execute({});
    assertEquals(response.error, "task:eval requires config.eval_id");
    assertEquals(uploads, []);
  });

  describe("managed AG-UI endpoint", () => {
    const LOCAL = "http://127.0.0.1:4311/api/ag-ui";
    const address = (label: string) => `https://${label}.production.veryfront.com/api/ag-ui`;

    it("treats the environment's own address like the project's slug address", async () => {
      const own = `vfe---${PROJECT_LABEL}-${ENVIRONMENT_LABEL}`;
      assertEquals(managedShape(await agentAdapterConfig(address(own))), {
        endpoint: LOCAL,
        forwardedHost: `${own}.production.veryfront.com`,
        environment: "production",
        durableFetch: true,
      });
      assertEquals(managedShape(await agentAdapterConfig(address("demo-project"))), {
        endpoint: LOCAL,
        forwardedHost: "demo-project.production.veryfront.com",
        environment: "production",
        durableFetch: true,
      });
    });

    it("keeps another project's, another environment's or a malformed address remote", async () => {
      for (
        const label of [
          `vfe---${OTHER_LABEL}-${ENVIRONMENT_LABEL}`,
          `vfe---${PROJECT_LABEL}-${OTHER_LABEL}`,
          `vfe---${PROJECT_LABEL}-${ENVIRONMENT_LABEL.slice(1)}`,
          "other-project",
        ]
      ) {
        const config = await agentAdapterConfig(address(label));
        assertEquals([config.endpoint, config.fetch], [address(label), undefined]);
      }
    });

    it("keeps the address remote unless the run is signed for that environment", async () => {
      const own = address(`vfe---${PROJECT_LABEL}-${ENVIRONMENT_LABEL}`);
      for (
        const [target, context] of [
          [{
            runtimeTargetKind: "environment",
            runtimeTargetEnvironmentId: "33333333-3333-4333-8333-333333333333",
          }, {}],
          [{}, { environmentId: ENVIRONMENT_ID }],
        ] as const
      ) {
        const config = await agentAdapterConfig(own, target, context);
        assertEquals([config.endpoint, config.fetch], [own, undefined]);
      }
    });
  });
});
