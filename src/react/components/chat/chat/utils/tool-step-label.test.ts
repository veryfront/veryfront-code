import { assertEquals } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { getToolStepLabel } from "./tool-step-label.ts";

describe("getToolStepLabel", () => {
  it("reads a known verb as a sentence in each phase, without the provider prefix", () => {
    assertEquals(getToolStepLabel("veryfront__search_knowledge", "running"), "Searching knowledge");
    assertEquals(getToolStepLabel("veryfront__search_knowledge", "done"), "Searched knowledge");
    assertEquals(
      getToolStepLabel("veryfront__search_knowledge", "failed"),
      "Error searching knowledge",
    );
    assertEquals(getToolStepLabel("veryfront__search_knowledge", "stopped"), "Search stopped");
  });

  it("reads an integration tool's action", () => {
    assertEquals(getToolStepLabel("gmail__get_email", "done"), "Read email");
    assertEquals(getToolStepLabel("salesforce__list_cases", "running"), "Listing cases");
  });

  it("shows any other tool's name in words, and that it failed", () => {
    assertEquals(getToolStepLabel("lookup_order", "done"), "Lookup order");
    assertEquals(getToolStepLabel("lookupOrder", "running"), "Lookup order");
    assertEquals(getToolStepLabel("web-search", "failed"), "Web search failed");
  });

  it("keeps a bare verb as a name rather than a sentence with no object", () => {
    assertEquals(getToolStepLabel("get_", "done"), "Get");
    assertEquals(getToolStepLabel("", "done"), "Tool call");
  });
});
