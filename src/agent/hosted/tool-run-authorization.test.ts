import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  hasHostedToolRunAuthorization,
  registerHostedToolRunAuthorization,
} from "./tool-run-authorization.ts";

describe("agent/hosted/tool-run-authorization", () => {
  it("binds a run with no current project (an account chat) only to tool contexts that name no project", () => {
    const carrier = {};
    registerHostedToolRunAuthorization(carrier, { projectId: undefined, runId: "run-1" });

    assertEquals(hasHostedToolRunAuthorization(carrier, { runId: "run-1" }), true);
    assertEquals(hasHostedToolRunAuthorization(carrier, { projectId: null, runId: "run-1" }), true);
    assertEquals(hasHostedToolRunAuthorization(carrier, { projectId: "", runId: "run-1" }), true);
    assertEquals(
      hasHostedToolRunAuthorization(carrier, { projectId: "project-1", runId: "run-1" }),
      false,
    );
    assertEquals(hasHostedToolRunAuthorization(carrier, { runId: "run-2" }), false);
  });

  it("binds a project run only to its own project and run", () => {
    const carrier = {};
    registerHostedToolRunAuthorization(carrier, { projectId: "project-1", runId: "run-1" });

    assertEquals(
      hasHostedToolRunAuthorization(carrier, { projectId: "project-1", runId: "run-1" }),
      true,
    );
    assertEquals(hasHostedToolRunAuthorization(carrier, { runId: "run-1" }), false);
    assertEquals(
      hasHostedToolRunAuthorization(carrier, { projectId: "project-2", runId: "run-1" }),
      false,
    );
  });
});
