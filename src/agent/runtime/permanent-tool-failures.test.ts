import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isPermanentToolError, PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import {
  recordPermanentToolFailure,
  refuseCallAfterPermanentToolFailure,
  runWithPermanentToolFailureRecord,
} from "./permanent-tool-failures.ts";

const SCHEMA_FAILURE = "Bounded hosted knowledge request failed (schema)";

function failRun(run: unknown[], toolName: string): void {
  recordPermanentToolFailure(run, toolName, new PermanentToolError(SCHEMA_FAILURE));
}

describe("permanent tool failure record", () => {
  it("refuses the incident's canonical search and delegation names", () => {
    // The incident's parent called these exact names.
    const run: unknown[] = [];
    failRun(run, "veryfront__search_knowledge");

    const search = refuseCallAfterPermanentToolFailure(run, "veryfront__search_knowledge", {
      query: "Father Mapple pulpit",
    });
    const delegation = refuseCallAfterPermanentToolFailure(run, "veryfront__invoke_agent", {
      prompt: "Search the book",
      tools: ["veryfront__search_knowledge"],
      context_mode: "fresh",
      max_steps: 3,
    });

    assert(isPermanentToolError(search));
    assert(isPermanentToolError(delegation));
    assert(delegation.message.includes("The agent was not invoked"), delegation.message);
  });

  it("matches a bare recorded name against canonical requests", () => {
    const run: unknown[] = [];
    failRun(run, "search_knowledge");

    assert(refuseCallAfterPermanentToolFailure(run, "veryfront__search_knowledge", {}));
    assert(
      refuseCallAfterPermanentToolFailure(run, "veryfront__invoke_agent", {
        tools: ["veryfront__search_knowledge"],
      }),
    );
  });

  it("matches a canonical recorded name against bare requests", () => {
    const run: unknown[] = [];
    failRun(run, "veryfront__search_knowledge");

    assert(refuseCallAfterPermanentToolFailure(run, "search_knowledge", {}));
    assert(
      refuseCallAfterPermanentToolFailure(run, "invoke_agent", { tools: ["search_knowledge"] }),
    );
  });

  it("refuses delegation without a tools list and allows one that leaves the tool out", () => {
    const run: unknown[] = [];
    failRun(run, "veryfront__search_knowledge");

    assert(refuseCallAfterPermanentToolFailure(run, "veryfront__invoke_agent", { prompt: "x" }));
    assertEquals(
      refuseCallAfterPermanentToolFailure(run, "veryfront__invoke_agent", {
        prompt: "x",
        tools: ["veryfront__web_search"],
      }),
      undefined,
    );
  });

  it("leaves other tools and transient failures alone", () => {
    const run: unknown[] = [];
    const transient = new Error("Bounded hosted knowledge request failed (transport)");
    assertEquals(recordPermanentToolFailure(run, "search_knowledge", transient), transient);
    assertEquals(refuseCallAfterPermanentToolFailure(run, "search_knowledge", {}), undefined);
    assertEquals(refuseCallAfterPermanentToolFailure(run, "invoke_agent", {}), undefined);

    failRun(run, "search_knowledge");
    assertEquals(refuseCallAfterPermanentToolFailure(run, "web_search", {}), undefined);
  });

  it("shares the record with runs started during a tool call", () => {
    const parent: unknown[] = [];
    const child: unknown[] = [];
    runWithPermanentToolFailureRecord(parent, () => failRun(child, "search_knowledge"));

    assert(refuseCallAfterPermanentToolFailure(parent, "search_knowledge", {}));
    assertEquals(refuseCallAfterPermanentToolFailure([], "search_knowledge", {}), undefined);
  });
});
