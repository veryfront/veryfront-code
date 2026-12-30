import { assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createInitialState } from "../state.ts";
import { renderHelpView } from "./help.ts";

describe("app help connection settings", () => {
  it("includes the bound development port", () => {
    const state = createInitialState();
    state.mcp.enabled = true;
    state.server.port = 4567;
    assertStringIncludes(renderHelpView(state), '"args": ["mcp","--port","4567"]');
  });
});
