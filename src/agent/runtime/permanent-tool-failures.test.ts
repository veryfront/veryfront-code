import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isPermanentToolError, PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import {
  exportPermanentToolFailures,
  recordPermanentToolFailure,
  refuseCallAfterPermanentToolFailure,
  restorePermanentToolFailures,
  type RunHasTool,
  runWithPermanentToolFailureRecord,
} from "./permanent-tool-failures.ts";

const SCHEMA_FAILURE = "Bounded hosted knowledge request failed (schema)";

// A run whose catalog has neither name as its own tool (a platform tool).
const noOwnTools: RunHasTool = () => false;

function failRun(run: unknown[], toolName: string, hasTool = noOwnTools): void {
  recordPermanentToolFailure(run, toolName, new PermanentToolError(SCHEMA_FAILURE), hasTool);
}

function refuse(
  run: unknown[],
  toolName: string,
  args: Record<string, unknown>,
  hasTool = noOwnTools,
): PermanentToolError | undefined {
  return refuseCallAfterPermanentToolFailure(run, toolName, args, hasTool);
}

describe("permanent tool failure record", () => {
  it("refuses the incident's canonical search and delegation names", () => {
    // The incident's parent called these exact names.
    const run: unknown[] = [];
    failRun(run, "veryfront__search_knowledge");

    const search = refuse(run, "veryfront__search_knowledge", {
      query: "Father Mapple pulpit",
    });
    const delegation = refuse(run, "veryfront__invoke_agent", {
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

    assert(refuse(run, "veryfront__search_knowledge", {}));
    assert(
      refuse(run, "veryfront__invoke_agent", {
        tools: ["veryfront__search_knowledge"],
      }),
    );
  });

  it("matches a canonical recorded name against bare requests", () => {
    const run: unknown[] = [];
    failRun(run, "veryfront__search_knowledge");

    assert(refuse(run, "search_knowledge", {}));
    assert(
      refuse(run, "invoke_agent", { tools: ["search_knowledge"] }),
    );
  });

  it("refuses delegation without a tools list and allows one that leaves the tool out", () => {
    const run: unknown[] = [];
    failRun(run, "veryfront__search_knowledge");

    assert(refuse(run, "veryfront__invoke_agent", { prompt: "x" }));
    assertEquals(
      refuse(run, "veryfront__invoke_agent", {
        prompt: "x",
        tools: ["veryfront__web_search"],
      }),
      undefined,
    );
  });

  it("leaves other tools and transient failures alone", () => {
    const run: unknown[] = [];
    const transient = new Error("Bounded hosted knowledge request failed (transport)");
    assertEquals(
      recordPermanentToolFailure(run, "search_knowledge", transient, noOwnTools),
      transient,
    );
    assertEquals(refuse(run, "search_knowledge", {}), undefined);
    assertEquals(refuse(run, "invoke_agent", {}), undefined);

    failRun(run, "search_knowledge");
    assertEquals(refuse(run, "web_search", {}), undefined);
  });

  it("shares the record with runs started during a tool call", () => {
    const parent: unknown[] = [];
    const child: unknown[] = [];
    runWithPermanentToolFailureRecord(parent, () => failRun(child, "search_knowledge"));

    assert(refuse(parent, "search_knowledge", {}));
    assertEquals(refuse([], "search_knowledge", {}), undefined);
  });

  it("keeps an authored tool apart from the framework tool with the same bare name", () => {
    // The agent has an authored search_knowledge and the framework's canonical one.
    const both: RunHasTool = (name) =>
      name === "search_knowledge" || name === "veryfront__search_knowledge";
    const run: unknown[] = [];
    failRun(run, "veryfront__search_knowledge", both);

    assertEquals(refuse(run, "search_knowledge", {}, both), undefined);
    assertEquals(refuse(run, "invoke_agent", { tools: ["search_knowledge"] }, both), undefined);
    assert(refuse(run, "veryfront__search_knowledge", {}, both));
    assert(refuse(run, "invoke_agent", { tools: ["veryfront__search_knowledge"] }, both));

    const authored: unknown[] = [];
    failRun(authored, "search_knowledge", both);
    assertEquals(refuse(authored, "veryfront__search_knowledge", {}, both), undefined);
    assert(refuse(authored, "search_knowledge", {}, both));
  });

  it("resolves a bare name to the run's only canonical tool", () => {
    const canonicalOnly: RunHasTool = (name) => name === "veryfront__search_knowledge";
    const run: unknown[] = [];
    failRun(run, "veryfront__search_knowledge", canonicalOnly);

    assert(refuse(run, "search_knowledge", {}, canonicalOnly));
    assert(refuse(run, "invoke_agent", { tools: ["search_knowledge"] }, canonicalOnly));
  });

  it("carries the record into a run resumed from a checkpoint", () => {
    const paused: unknown[] = [];
    assertEquals(exportPermanentToolFailures(paused), undefined);
    failRun(paused, "veryfront__search_knowledge");

    // The checkpoint is JSON: the resumed run gets a new history array.
    const saved = JSON.parse(JSON.stringify(exportPermanentToolFailures(paused)));
    const resumed: unknown[] = [];
    restorePermanentToolFailures(resumed, saved);

    const refusal = refuse(resumed, "veryfront__search_knowledge", {});
    assert(isPermanentToolError(refusal));
    assert(refusal.message.includes(SCHEMA_FAILURE), refusal.message);
    assert(refuse(resumed, "invoke_agent", { prompt: "x" }));
  });
});
