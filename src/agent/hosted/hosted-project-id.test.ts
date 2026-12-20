import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { hostedProjectIdOrNull, hostedRunProjectId } from "./hosted-project-id.ts";

const PROJECT_ID = "10000000-1000-4000-8000-100000000001";
const RUN_PROJECT_ID = "10000000-1000-4000-8000-100000000002";

describe("agent/hosted/hosted-project-id", () => {
  it("maps every spelling of no project to null", () => {
    assertEquals(hostedProjectIdOrNull(""), null);
    assertEquals(hostedProjectIdOrNull(undefined), null);
    assertEquals(hostedProjectIdOrNull(null), null);
    assertEquals(hostedProjectIdOrNull(PROJECT_ID), PROJECT_ID);
  });

  it("binds a request to its project, or with none to the run's verified project", () => {
    assertEquals(
      hostedRunProjectId({ projectId: PROJECT_ID, serverResolvedRunProjectId: RUN_PROJECT_ID }),
      PROJECT_ID,
    );
    // An account chat names no project, as null or as "".
    for (const projectId of [null, ""]) {
      assertEquals(
        hostedRunProjectId({ projectId, serverResolvedRunProjectId: RUN_PROJECT_ID }),
        RUN_PROJECT_ID,
      );
      assertEquals(hostedRunProjectId({ projectId }), null);
      assertEquals(hostedRunProjectId({ projectId, serverResolvedRunProjectId: "" }), null);
    }
  });
});
