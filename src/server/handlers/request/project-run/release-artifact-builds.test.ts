import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HandlerContext } from "../../types.ts";
import type { ProjectRunExecuteResponse } from "./contract.ts";
import {
  executeDependencyArtifactBuildRun,
  executeReleaseAssetBuildRun,
} from "./release-artifact-builds.ts";

type BuildRun = typeof executeReleaseAssetBuildRun;

function runBuild(
  execute: BuildRun,
  config: Record<string, unknown>,
  signal = new AbortController().signal,
): { owned: () => boolean; result: Promise<ProjectRunExecuteResponse> } {
  let owned = false;
  const result = execute({
    request: {
      runId: "build-run",
      projectId: "project-1",
      kind: "task",
      target: "task:build",
      config,
    },
    ctx: { projectId: "project-1", proxyToken: "test-token" } as HandlerContext,
    req: new Request("https://example.test/execute"),
    signal,
    onExecutionOwned: () => {
      owned = true;
    },
  });
  return { owned: () => owned, result };
}

describe("release artifact build validation", () => {
  for (
    const [name, execute, config, message] of [
      [
        "release asset build requires a release id and version",
        executeReleaseAssetBuildRun,
        { releaseId: "release-1" },
        "Missing release_id or release_version for release asset build",
      ],
      [
        "dependency artifact build rejects unknown input",
        executeDependencyArtifactBuildRun,
        { artifact_id: "artifact-1", unexpected: true },
        "Invalid dependency artifact build input",
      ],
    ] as const
  ) {
    it(name, async () => {
      const run = runBuild(execute, config);
      const result = await run.result;
      assertEquals(result.success, false);
      assertStringIncludes(result.error!, message);
      assertEquals(result.logs, null);
      assertEquals(run.owned(), false);
    });
  }

  for (
    const [name, execute] of [
      ["release asset build", executeReleaseAssetBuildRun],
      ["dependency artifact build", executeDependencyArtifactBuildRun],
    ] as const
  ) {
    it(`${name} rethrows cancellation instead of reporting a failure`, async () => {
      const controller = new AbortController();
      const reason = new Error("run stopped");
      controller.abort(reason);
      const run = runBuild(execute, {}, controller.signal);
      const error = await assertRejects(() => run.result);
      assertEquals(error, reason);
      assertEquals(run.owned(), false);
    });
  }
});
