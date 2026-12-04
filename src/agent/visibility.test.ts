import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  DEFAULT_AGENT_VISIBILITY,
  isAgentListed,
  parseAgentListed,
  parseAgentVisibility,
  resolveAgentVisibility,
} from "./visibility.ts";

describe("agent visibility", () => {
  it("defaults to account", () => {
    assertEquals(DEFAULT_AGENT_VISIBILITY, "account");
    assertEquals(resolveAgentVisibility({}), "account");
    assertEquals(parseAgentVisibility(undefined), undefined);
  });

  it("accepts account and project", () => {
    assertEquals(parseAgentVisibility("account"), "account");
    assertEquals(parseAgentVisibility("project"), "project");
    assertEquals(resolveAgentVisibility({ visibility: "project" }), "project");
  });

  it("rejects any other value with a clear error", () => {
    for (const value of ["hidden", "Account", "", null, true, ["account"]]) {
      const error = assertThrows(() => parseAgentVisibility(value, "support"));
      assertStringIncludes(
        (error as Error).message,
        'Agent "support" "visibility" must be "account" or "project"',
      );
    }
  });
});

describe("agent listed", () => {
  it("defaults to listed", () => {
    assertEquals(isAgentListed({}), true);
    assertEquals(parseAgentListed(undefined), undefined);
  });

  it("accepts booleans", () => {
    assertEquals(parseAgentListed(true), true);
    assertEquals(parseAgentListed(false), false);
    assertEquals(isAgentListed({ listed: false }), false);
  });

  it("rejects any other value with a clear error", () => {
    for (const value of ["false", 0, null]) {
      const error = assertThrows(() => parseAgentListed(value, "helper"));
      assertStringIncludes(
        (error as Error).message,
        'Agent "helper" "listed" must be true or false',
      );
    }
  });
});
