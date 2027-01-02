import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing";
import {
  runWithProjectEnv,
  runWithTrustedProjectEnv,
  type TrustedProjectEnvIdentity,
} from "#veryfront/server/project-env/storage.ts";
import { isHostProjectRun, recordServedProjects } from "#veryfront/agent/runtime/host-project.ts";

describe("isHostProjectRun before a server starts", () => {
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
      // Known IDs decide, as a slug can change.
      [{ projectId: "id-1", projectSlug: "renamed" }, "id-1", true],
      [{ projectId: "id-2", projectSlug: "acme" }, "id-1", false],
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

const isAllowed = (identity: TrustedProjectEnvIdentity) =>
  runWithTrustedProjectEnv({}, identity, () => isHostProjectRun("acme"));

// The record belongs to the process, so these steps run in this order.
describe("isHostProjectRun on a started server", () => {
  it("is true for every run when the server serves one project", () => {
    recordServedProjects("one");
    assertEquals(isHostProjectRun("acme"), true);
    assertEquals(isAllowed({ projectId: "local-app", projectSlug: "local-app" }), true);
  });

  it("needs the same project when the server serves many", async () => {
    await withEnv({ VERYFRONT_PROJECT_ID: "id-1" }, async () => recordServedProjects("many"));
    assertEquals(isHostProjectRun("acme"), false);
    assertEquals(runWithProjectEnv({}, () => isHostProjectRun("acme")), false);
    assertEquals(isAllowed({}), false);
    assertEquals(isAllowed({ projectId: "id-1", projectSlug: "renamed" }), true);
    assertEquals(isAllowed({ projectId: "id-2", projectSlug: "acme" }), false);
    assertEquals(isAllowed({ projectSlug: "acme" }), true);
    assertEquals(isAllowed({ projectSlug: "other" }), false);
  });

  it("stays a server for many projects", () => {
    recordServedProjects("one");
    assertEquals(isHostProjectRun("acme"), false);
    assertEquals(isAllowed({ projectId: "id-2", projectSlug: "other" }), false);
  });
});
