import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isProjectEnvUnavailable, markProjectEnvUnavailable } from "./project-env-contract.ts";

describe("project environment availability", () => {
  it("tracks identity independently from an empty environment's contents", () => {
    const unavailable = Object.freeze({});
    const available = Object.freeze({});
    assertEquals(isProjectEnvUnavailable(undefined), false);
    assertEquals(isProjectEnvUnavailable(unavailable), false);
    markProjectEnvUnavailable(unavailable);
    markProjectEnvUnavailable(unavailable);
    assertEquals(isProjectEnvUnavailable(unavailable), true);
    assertEquals(isProjectEnvUnavailable(available), false);
    assertEquals(Object.keys(unavailable), []);
  });
});
