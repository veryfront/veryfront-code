import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HandlerContext } from "../../types.ts";
import { executeStyleArtifactBuildRun } from "./style-artifact-build.ts";

describe("style artifact build validation", () => {
  for (
    const [name, proxyToken, message] of [
      [
        "checks credentials before selecting a source",
        undefined,
        "Missing project runtime API token",
      ],
      [
        "rejects competing selectors",
        "test-token",
        "Exactly one style artifact selector is required",
      ],
    ] as const
  ) {
    it(name, async () => {
      let owned = false;
      const result = await executeStyleArtifactBuildRun({
        request: {
          runId: "style-run",
          projectId: "project-1",
          kind: "task",
          target: "task:style-artifact-build",
          config: { branch: "main", releaseId: "release-1" },
        },
        ctx: { projectId: "project-1", proxyToken } as HandlerContext,
        req: new Request("https://example.test/execute"),
        signal: new AbortController().signal,
        onExecutionOwned: () => {
          owned = true;
        },
      });
      assertEquals(result.success, false);
      assertStringIncludes(result.error!, message);
      assertEquals(result.logs, null);
      assertEquals(owned, false);
    });
  }
});
