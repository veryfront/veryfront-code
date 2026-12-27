import { assertEquals } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { getToolGroupStep, getToolStepLabel } from "./tool-step-label.ts";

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

describe("getToolGroupStep", () => {
  const call = (toolName: string, state: string, errorText?: string) => ({
    toolName,
    state,
    errorText,
  });

  it("reads finished calls as one sentence with the count", () => {
    assertEquals(
      getToolGroupStep([
        call("veryfront__search_knowledge", "output-available"),
        call("veryfront__get_file", "output-available"),
        call("veryfront__search_knowledge", "output-available"),
      ]),
      { label: "Searched knowledge, read file · 3", phase: "done" },
    );
  });

  it("names the call in progress and how many have landed", () => {
    assertEquals(
      getToolGroupStep([
        call("veryfront__search_knowledge", "output-available"),
        call("veryfront__get_file", "input-available"),
      ]),
      { label: "Reading file · 1 of 2", phase: "running" },
    );
  });

  it("counts failures after what landed, and names a run where nothing landed by its failure", () => {
    assertEquals(
      getToolGroupStep([
        call("search_docs", "output-available"),
        call("search_docs", "output-error", "boom"),
      ]).label,
      "Searched docs · 1, 1 failed",
    );
    assertEquals(
      getToolGroupStep([
        call("search_docs", "output-error", "boom"),
        call("search_docs", "output-error", "boom"),
      ]),
      { label: "Error searching docs · 2", phase: "failed" },
    );
  });

  it("names only the calls that landed, never a failed or denied one as done", () => {
    assertEquals(
      getToolGroupStep([
        call("search_docs", "output-available"),
        call("delete_file", "output-error", "boom"),
      ]).label,
      "Searched docs · 1, 1 failed",
    );
    assertEquals(
      getToolGroupStep([
        call("search_docs", "output-available"),
        call("delete_file", "output-denied"),
      ]).label,
      "Searched docs · 1 · 1 stopped",
    );
  });

  it("names a run where nothing landed by its failed call, not an earlier stopped one", () => {
    assertEquals(
      getToolGroupStep([
        call("search_docs", "output-denied"),
        call("delete_file", "output-error", "boom"),
      ]),
      { label: `${getToolStepLabel("delete_file", "failed")} · 1`, phase: "failed" },
    );
  });

  it("says a run with a call waiting on approval needs approval, ahead of a running call", () => {
    const waiting = getToolStepLabel("delete_file", "waiting");
    assertEquals(
      getToolGroupStep([
        call("search_docs", "output-available"),
        call("delete_file", "approval-requested"),
      ]),
      { label: `${waiting} · 1 of 2`, phase: "waiting" },
    );
    assertEquals(
      getToolGroupStep([
        call("delete_file", "approval-requested"),
        call("search_docs", "input-available"),
      ]),
      { label: `${waiting} · 0 of 2`, phase: "waiting" },
    );
    assertEquals(
      getToolGroupStep([
        call("delete_file", "approval-requested"),
        call("delete_file", "approval-requested"),
      ]),
      { label: `${waiting} · 0 of 2`, phase: "waiting" },
    );
  });

  it("counts a completed call as landed", () => {
    assertEquals(getToolGroupStep([call("search_docs", "completed")]).phase, "done");
  });

  it("says a run Stop ended was stopped", () => {
    assertEquals(
      getToolGroupStep([call("search_docs", "stopped"), call("search_docs", "output-denied")]),
      { label: "Search stopped · 2", phase: "stopped" },
    );
  });
});
