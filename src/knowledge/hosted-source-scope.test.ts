import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertInstanceOf,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createAgentKnowledgeSource,
  createAgentKnowledgeTool,
} from "#veryfront/agent/runtime/knowledge-tools.ts";
import type { AgentConfig } from "#veryfront/agent/types.ts";
import {
  claimFrameworkKnowledgeMarker,
  claimHostedKnowledgeSourceReader,
  type HostedKnowledgeSourceScope,
  isFrameworkKnowledgeOptions,
  runWithHostedKnowledgeSource,
  type SourceReleaseKnowledgeFile,
} from "./hosted-source-scope.ts";
import { createSearchKnowledgeTool } from "./knowledge.ts";

const RELEASE_FILES: readonly SourceReleaseKnowledgeFile[] = [
  {
    path: "knowledge/returns-policy.md",
    content: "---\ntitle: Returns policy\n---\n\nReturns within 45 days.",
  },
  {
    path: "knowledge/internal-pricing.md",
    content: "---\ntitle: Internal pricing\n---\n\nReturns margin notes.",
  },
  { path: "agents/support.md", content: "---\nname: Support\n---\n\nReturns agent." },
];

function sourceScope(knowledge: HostedKnowledgeSourceScope["knowledge"]) {
  const calls: number[] = [];
  const scope: HostedKnowledgeSourceScope = {
    releaseId: "release-1",
    knowledge,
    listKnowledgeFiles: () => {
      calls.push(calls.length);
      return Promise.resolve(RELEASE_FILES);
    },
  };
  return { scope, calls };
}

function paths(result: unknown): string[] {
  return (result as { data: Array<{ path: string }> }).data.map((item) => item.path);
}

function frameworkTool(knowledge: AgentConfig["knowledge"]) {
  const knowledgeTool = createAgentKnowledgeTool({ id: "support", knowledge } as AgentConfig);
  if (!knowledgeTool) throw new Error("knowledge tool expected");
  return knowledgeTool;
}

describe("hosted knowledge source binding", () => {
  it("requires exact quotes even when the agent allows close paraphrases", async () => {
    for (const knowledge of [true, "knowledge/**"]) {
      const source = createAgentKnowledgeSource({
        system: "Quote or closely paraphrase it with the page number when possible.",
        knowledge,
        tools: true,
      });
      if (!source) throw new Error("knowledge source expected");
      const [tool] = await source.listTools();
      assertExists(tool);
      assertEquals(tool.name, "veryfront__search_knowledge");
      assertStringIncludes(tool.description, "character for character");
      assertStringIncludes(tool.description, "single returned passage or document");
      assertStringIncludes(tool.description, "at least six words when possible");
      assertStringIncludes(tool.description, "Never edit or add brackets inside quotation marks");
      assertStringIncludes(tool.description, "Rephrase your own sentence around the quote");
    }
  });

  it("distinguishes follow-up context from evidence in search summaries and quotes", () => {
    for (const knowledge of [true, "knowledge/**"]) {
      const { description } = frameworkTool(knowledge);
      assertStringIncludes(description, "browse mode lists files without matching passages");
      assertStringIncludes(description, "Use chat history to understand follow-ups");
      assertStringIncludes(description, "Summarize only results from this turn");
      assertStringIncludes(
        description,
        "Omit earlier results unless asked to recall or compare them",
      );
      assertStringIncludes(
        description,
        "When asked for a citation, quote a supporting sentence if available",
      );
      assertStringIncludes(description, "Never quote earlier messages as search results");
    }
    const custom = createSearchKnowledgeTool({ description: "Search my library." });
    assertEquals(custom.description, "Search my library.");
  });

  it("serves the framework tool from the bound source release", async () => {
    const { scope, calls } = sourceScope(true);
    const result = await runWithHostedKnowledgeSource(
      scope,
      () => frameworkTool(true).execute({ query: "knowledge" }),
    );

    // agents/support.md is outside the knowledge folder and never served.
    assertEquals(paths(result).sort((left, right) => left.localeCompare(right)), [
      "knowledge/internal-pricing.md",
      "knowledge/returns-policy.md",
    ]);
    assertEquals(calls.length, 1);
  });

  it("rejects a continuation from another release or signed selection", async () => {
    const { scope, calls } = sourceScope(true);
    const tool = frameworkTool(true);
    const first = await runWithHostedKnowledgeSource(
      scope,
      () => tool.execute({ query: "returns", limit: 1 }),
    );
    const cursor = (first as { page_info: { next: string } }).page_info.next;
    assertEquals(typeof cursor, "string");
    await runWithHostedKnowledgeSource(scope, () => tool.execute({ cursor }));
    for (const other of [{ ...scope, releaseId: "release-2" }, sourceScope("knowledge/**").scope]) {
      await assertRejects(() =>
        runWithHostedKnowledgeSource(other, () => tool.execute({ cursor }))
      );
    }
    assertEquals(calls.length, 2);
  });

  it("caps a broader tool at the signed agent's selection", async () => {
    const { scope } = sourceScope(["knowledge/returns-policy.md"]);
    const result = await runWithHostedKnowledgeSource(
      scope,
      () => frameworkTool(true).execute({ query: "returns" }),
    );

    assertEquals(paths(result), ["knowledge/returns-policy.md"]);
  });

  it("keeps the tool's own narrower selection", async () => {
    const { scope } = sourceScope(true);
    const result = await runWithHostedKnowledgeSource(
      scope,
      () => frameworkTool(["knowledge/internal-pricing.md"]).execute({ query: "returns" }),
    );

    assertEquals(paths(result), ["knowledge/internal-pricing.md"]);
  });

  it("intersects signed and tool permissions when ranking linked passages", async () => {
    const { scope } = sourceScope({ "knowledge/**": true, "knowledge/payroll.md": false });
    const tool = frameworkTool({ "knowledge/**": true, "knowledge/budget.md": false });
    const result = await runWithHostedKnowledgeSource({
      ...scope,
      listKnowledgeFiles: () =>
        Promise.resolve([{
          path: "knowledge/guide.md",
          content: "Policy [wages](payroll.md) [expenses](budget.md) [travel](travel.md)",
        }]),
    }, () => tool.execute({ query: "policy" }));
    assertEquals((result as { data: { passages: { text: string }[] }[] }).data[0]?.passages, [{
      text: "Policy",
    }]);
  });

  it("reads nothing when the signed agent selects no knowledge", async () => {
    const { scope, calls } = sourceScope(false);
    const result = await runWithHostedKnowledgeSource(
      scope,
      () => frameworkTool(true).execute({ query: "returns" }),
    );

    assertEquals(paths(result), []);
    assertEquals(calls.length, 0);
  });

  // The guide text an agent wrote into `knowledge` instead of a path, which
  // every path matcher reads as a glob that matches nothing.
  const GUIDE_PARAGRAPH =
    "House Sitter Guide: Guests are close friends looking after the home while the owners travel.";

  it("refuses an agent knowledge entry that matches no knowledge file", async () => {
    const { scope } = sourceScope(true);
    const error = await assertRejects(
      () =>
        runWithHostedKnowledgeSource(
          scope,
          () => frameworkTool([GUIDE_PARAGRAPH]).execute({ query: "returns" }),
        ),
      Error,
      'Agent "support" has knowledge entries that match no knowledge file',
    );

    // The message reaches the model and the persisted conversation, so the
    // guide text itself must not appear in it: name the entry by position.
    assertInstanceOf(error, Error);
    assertStringIncludes(
      error.message,
      `entry 1 (${GUIDE_PARAGRAPH.length} characters that are not a path; value omitted)`,
    );
    assertEquals(error.message.includes("House Sitter Guide"), false);
    assertEquals(error.message.includes("close friends"), false);
  });

  it("omits unmatched entry text from the structured error context", async () => {
    const { scope } = sourceScope(true);
    const error = await assertRejects(() =>
      runWithHostedKnowledgeSource(
        scope,
        () => frameworkTool([GUIDE_PARAGRAPH, "knowledge/absent.md"]).execute({ query: "returns" }),
      )
    );

    assertInstanceOf(error, Error);
    const context = (error as { context?: Record<string, unknown> }).context;
    // A path is not sensitive and stays readable; the guide text is reported by
    // position and length only, so nothing persists its content.
    assertEquals(context?.unmatchedKnowledgeEntries, [
      { position: 1, length: GUIDE_PARAGRAPH.length },
      { position: 2, pattern: "knowledge/absent.md", length: 19 },
    ]);
    assertEquals(JSON.stringify(context).includes("House Sitter Guide"), false);
  });

  it("refuses an agent knowledge glob that currently matches no knowledge file", async () => {
    const { scope } = sourceScope(true);
    await assertRejects(
      () =>
        runWithHostedKnowledgeSource(
          scope,
          () => frameworkTool(["knowledge/manuals/**"]).execute({ query: "returns" }),
        ),
      Error,
      'Agent "support" has knowledge entries that match no knowledge file: "knowledge/manuals/**"',
    );
  });

  it("reports every unmatched agent knowledge entry at once", async () => {
    const { scope } = sourceScope(true);
    await assertRejects(
      () =>
        runWithHostedKnowledgeSource(
          scope,
          () =>
            frameworkTool([
              "knowledge/returns-policy.md",
              "knowledge/absent.md",
              "knowledge/gone/**",
            ]).execute({ query: "returns" }),
        ),
      Error,
      '"knowledge/absent.md", "knowledge/gone/**"',
    );
  });

  it("keeps an agent knowledge exclusion that matches no knowledge file", async () => {
    const { scope } = sourceScope(true);
    const result = await runWithHostedKnowledgeSource(
      scope,
      () =>
        frameworkTool({
          "knowledge/returns-policy.md": true,
          "knowledge/absent.md": false,
        }).execute({ query: "returns" }),
    );

    assertEquals(paths(result), ["knowledge/returns-policy.md"]);
  });

  it("resolves agent knowledge entries before the signed selection narrows them", async () => {
    // The publisher's bound is not the agent author's mistake: a path the
    // signed selection withholds still names a file in the release.
    const { scope } = sourceScope(["knowledge/returns-policy.md"]);
    const result = await runWithHostedKnowledgeSource(
      scope,
      () => frameworkTool(["knowledge/internal-pricing.md"]).execute({ query: "returns" }),
    );

    assertEquals(paths(result), []);
  });

  it("marks only framework-built tool options", () => {
    assertEquals(isFrameworkKnowledgeOptions({ id: "custom_search" }), false);
    assertEquals(createSearchKnowledgeTool({ id: "custom_search" }).id, "custom_search");
  });

  it("hands the source reader and the framework marker out only once", () => {
    assertThrows(() => claimHostedKnowledgeSourceReader(), Error, "already claimed");
    assertThrows(() => claimFrameworkKnowledgeMarker(), Error, "already claimed");
  });
});
