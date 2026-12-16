import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { defineSchema } from "#veryfront/schemas";
import { type Tool, tool } from "#veryfront/tool";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isPermanentToolError, PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import {
  PermanentToolFailureRecord,
  permanentToolFailureRecordFor,
  type RunToolBindings,
  runWithPermanentToolFailureRecord,
} from "./permanent-tool-failures.ts";

const SCHEMA_FAILURE = "Bounded hosted knowledge request failed (schema)";

// A run whose catalog binds neither name itself (a platform tool).
const noOwnTools: RunToolBindings = () => undefined;

/** A catalog that binds exactly `names`, each to its own implementation. */
function ownTools(agentId: string, ...names: string[]): RunToolBindings {
  const bound = new Map(names.map((name) => [name, {
    agentId,
    implementation: tool({
      id: name,
      description: name,
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: () => ({}),
    }) as Tool,
  }]));
  return (name) => bound.get(name);
}

function failRun(run: PermanentToolFailureRecord, toolName: string, bindings = noOwnTools): void {
  run.record(toolName, new PermanentToolError(SCHEMA_FAILURE), bindings);
}

function refuse(
  run: PermanentToolFailureRecord,
  toolName: string,
  args: Record<string, unknown>,
  bindings = noOwnTools,
): PermanentToolError | undefined {
  return run.refuse(toolName, args, bindings);
}

describe("permanent tool failure record", () => {
  it("refuses the incident's canonical search and delegation names", () => {
    // The incident's parent called these exact names.
    const run = new PermanentToolFailureRecord();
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
    const run = new PermanentToolFailureRecord();
    failRun(run, "search_knowledge");

    assert(refuse(run, "veryfront__search_knowledge", {}));
    assert(
      refuse(run, "veryfront__invoke_agent", {
        tools: ["veryfront__search_knowledge"],
      }),
    );
  });

  it("matches a canonical recorded name against bare requests", () => {
    const run = new PermanentToolFailureRecord();
    failRun(run, "veryfront__search_knowledge");

    assert(refuse(run, "search_knowledge", {}));
    assert(
      refuse(run, "invoke_agent", { tools: ["search_knowledge"] }),
    );
  });

  it("refuses delegation without a tools list and allows one that leaves the tool out", () => {
    const run = new PermanentToolFailureRecord();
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
    const run = new PermanentToolFailureRecord();
    const transient = new Error("Bounded hosted knowledge request failed (transport)");
    assertEquals(
      run.record("search_knowledge", transient, noOwnTools),
      transient,
    );
    assertEquals(refuse(run, "search_knowledge", {}), undefined);
    assertEquals(refuse(run, "invoke_agent", {}), undefined);

    failRun(run, "search_knowledge");
    assertEquals(refuse(run, "web_search", {}), undefined);
  });

  it("shares the record with runs started during a tool call", () => {
    const parent = permanentToolFailureRecordFor([]);
    const child = runWithPermanentToolFailureRecord(
      parent,
      () => permanentToolFailureRecordFor([]),
    );
    failRun(child, "search_knowledge");

    assert(refuse(parent, "search_knowledge", {}));
    assertEquals(refuse(permanentToolFailureRecordFor([]), "search_knowledge", {}), undefined);
  });

  it("keeps an authored tool apart from the framework tool with the same bare name", () => {
    // The agent has an authored search_knowledge and the framework's canonical one.
    const both = ownTools("agent", "search_knowledge", "veryfront__search_knowledge");
    const run = new PermanentToolFailureRecord();
    failRun(run, "veryfront__search_knowledge", both);

    assertEquals(refuse(run, "search_knowledge", {}, both), undefined);
    assertEquals(refuse(run, "invoke_agent", { tools: ["search_knowledge"] }, both), undefined);
    assert(refuse(run, "veryfront__search_knowledge", {}, both));
    assert(refuse(run, "invoke_agent", { tools: ["veryfront__search_knowledge"] }, both));

    const authored = new PermanentToolFailureRecord();
    failRun(authored, "search_knowledge", both);
    assertEquals(refuse(authored, "veryfront__search_knowledge", {}, both), undefined);
    assert(refuse(authored, "search_knowledge", {}, both));
  });

  it("resolves a bare name to the run's only canonical tool", () => {
    const canonicalOnly = ownTools("agent", "veryfront__search_knowledge");
    const run = new PermanentToolFailureRecord();
    failRun(run, "veryfront__search_knowledge", canonicalOnly);

    assert(refuse(run, "search_knowledge", {}, canonicalOnly));
    assert(refuse(run, "invoke_agent", { tools: ["search_knowledge"] }, canonicalOnly));
  });

  it("keeps another agent's binding of the same name apart", () => {
    const run = new PermanentToolFailureRecord();
    failRun(run, "search_knowledge", ownTools("child", "search_knowledge"));

    const parent = ownTools("parent", "search_knowledge");
    assertEquals(refuse(run, "search_knowledge", {}, parent), undefined);
    assertEquals(refuse(run, "invoke_agent", { prompt: "x" }, parent), undefined);
  });

  it("carries the record into a run resumed from a checkpoint", () => {
    const paused = new PermanentToolFailureRecord();
    assertEquals(paused.export(), undefined);
    const authored = ownTools("agent", "search_knowledge");
    failRun(paused, "veryfront__search_knowledge");
    failRun(paused, "search_knowledge", authored);

    // The checkpoint is JSON, and the resumed run binds new implementations.
    const saved = JSON.parse(JSON.stringify(paused.export()));
    const resumed = new PermanentToolFailureRecord();
    resumed.restore(saved);

    const refusal = refuse(resumed, "veryfront__search_knowledge", {});
    assert(isPermanentToolError(refusal));
    assert(refusal.message.includes(SCHEMA_FAILURE), refusal.message);
    assert(refuse(resumed, "search_knowledge", {}, ownTools("agent", "search_knowledge")));
    assert(refuse(resumed, "invoke_agent", { prompt: "x" }));
  });
});
