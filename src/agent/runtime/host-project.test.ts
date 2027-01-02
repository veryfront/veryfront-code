import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing";
import {
  runWithProjectEnv,
  runWithTrustedProjectEnv,
} from "#veryfront/server/project-env/storage.ts";
import { isHostProjectRun } from "./host-project.ts";

describe("isHostProjectRun", () => {
  it("is true without a project identity", () => {
    assertEquals(isHostProjectRun("acme"), true);
    assertEquals(runWithProjectEnv({}, () => isHostProjectRun("acme")), true);
    assertEquals(runWithTrustedProjectEnv({}, {}, () => isHostProjectRun("acme")), true);
  });

  it("compares a project identity by slug or ID", async () => {
    const cases = [
      [{ projectId: "id-1", projectSlug: "acme" }, "", true],
      [{ projectSlug: "acme" }, "", true],
      // VERYFRONT_PROJECT_SLUG can hold an ID.
      [{ projectId: "acme", projectSlug: "other" }, "", true],
      [{ projectId: "id-1" }, "id-1", true],
      [{ projectId: "id-1" }, "", false],
      [{ projectId: "id-2" }, "id-1", false],
      [{ projectId: "id-2", projectSlug: "other" }, "id-1", false],
      [{ environmentId: "env-1" }, "id-1", false],
    ] as const;
    for (const [identity, hostId, expected] of cases) {
      await withEnv({ VERYFRONT_PROJECT_ID: hostId }, async () => {
        assertEquals(
          runWithTrustedProjectEnv(
            { VERYFRONT_PROJECT_ID: "id-2" },
            identity,
            () => isHostProjectRun("acme"),
          ),
          expected,
          JSON.stringify(identity),
        );
      });
    }
  });
});
