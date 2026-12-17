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
    assertEquals(getToolStepLabel("lookup_order", "done"), "Ran lookup order");
    assertEquals(getToolStepLabel("lookupOrder", "running"), "Running lookup order");
    assertEquals(getToolStepLabel("web-search", "failed"), "Web search failed");
    assertEquals(getToolStepLabel("web-search", "stopped"), "Web search stopped");
  });

  it("keeps a bare verb as a name rather than a sentence with no object", () => {
    assertEquals(getToolStepLabel("get_", "done"), "Ran get");
    assertEquals(getToolStepLabel("", "done"), "Ran tool call");
  });

  it("says a call paused on the user needs approval, whatever the tool", () => {
    assertEquals(
      getToolStepLabel("crm__delete_records", "waiting"),
      "Delete records needs approval",
    );
    assertEquals(getToolStepLabel("lookup_order", "waiting"), "Lookup order needs approval");
  });

  it("gives every phase of a tool its own words", () => {
    const phases = ["waiting", "running", "done", "failed", "stopped"] as const;
    for (const toolName of ["crm__delete_records", "lookup_order", ""]) {
      const labels = new Set(phases.map((phase) => getToolStepLabel(toolName, phase)));
      assertEquals(labels.size, phases.length, toolName);
    }
  });
});
