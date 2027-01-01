import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import type { HandlerContext } from "../../types.ts";
import type { ProjectRunExecuteHandlerDeps } from "../project-run-execute.handler.ts";
import type { ProjectRunExecuteRequest } from "./contract.ts";
import { executeWorkflowRun } from "./workflow-execution.ts";

const ctx = { projectDir: "/project", adapter: {}, debug: false } as unknown as HandlerContext;

function request(resume?: ProjectRunExecuteRequest["resume"]): ProjectRunExecuteRequest {
  return {
    runId: "run-1",
    projectId: "project-1",
    target: "workflow:missing",
    input: {},
    ...(resume ? { resume } : {}),
  } as ProjectRunExecuteRequest;
}

function deps(
  findWorkflowById: ProjectRunExecuteHandlerDeps["findWorkflowById"],
): ProjectRunExecuteHandlerDeps {
  return {
    ensureProjectDiscovery: () => Promise.resolve({} as never),
    findWorkflowById,
    now: () => 1_000,
  } as Partial<ProjectRunExecuteHandlerDeps> as ProjectRunExecuteHandlerDeps;
}

describe("project run workflow execution", () => {
  it("reports a missing workflow and settles the stop of an initial dispatch", async () => {
    const stops: Array<boolean | undefined> = [];

    const response = await executeWorkflowRun(
      request(),
      ctx,
      new AbortController().signal,
      deps(() => Promise.resolve(null)),
      (recheck) => {
        stops.push(recheck);
        return Promise.resolve();
      },
    );

    assertEquals(response, {
      success: false,
      error: "Workflow not found: missing",
      logs: null,
      duration_ms: 0,
    });
    assertEquals(stops, [true, true]);
  });

  it("marks a new run retryable when discovery is unavailable but not a resumed one", async () => {
    const unavailable = deps(async () => {
      throw new DiscoveryUnavailableError("down");
    });
    const released: string[] = [];

    const fresh = await executeWorkflowRun(
      request(),
      ctx,
      new AbortController().signal,
      unavailable,
    );
    const resumed = await executeWorkflowRun(
      request({ signal: "resume" } as unknown as ProjectRunExecuteRequest["resume"]),
      ctx,
      new AbortController().signal,
      unavailable,
      undefined,
      undefined,
      () => released.push("released"),
    );

    assertEquals(fresh.success, false);
    assertEquals(fresh.retryable, true);
    assertEquals(resumed.success, false);
    assertEquals(resumed.retryable, undefined);
    assertEquals(released, ["released"]);
  });
});
