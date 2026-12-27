import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import { missingCloudProjectHint } from "./inference-diagnostics.ts";
import { MISSING_CLOUD_PROJECT_MESSAGE } from "./inference-setup.ts";

describe("agent/inference-diagnostics", () => {
  for (
    const [apiToken, projectSlug, serviceLayer, expected] of [
      ["test-key", "", "", true],
      [" test-key ", " ", "", true],
      ["", "", "", false],
      [" ", "", "", false],
      ["test-key", "project", "", false],
      ["test-key", "", "local", false],
      ["test-key", "", "cloud", true],
    ] as const
  ) {
    it(`selects the missing-project hint for ${JSON.stringify({ hasToken: !!apiToken.trim(), hasProject: !!projectSlug.trim(), serviceLayer })}`, () => {
      runWithVeryfrontCloudContext({ apiToken, projectSlug, serviceLayer }, () => {
        assertEquals(
          missingCloudProjectHint(),
          expected ? MISSING_CLOUD_PROJECT_MESSAGE : undefined,
        );
      });
    });
  }
});
