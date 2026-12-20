import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "@std/assert";
import { it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { createAgentKnowledgeTool } from "#veryfront/agent/runtime/knowledge-tools.ts";
import type { AgentConfig } from "#veryfront/agent/types.ts";

// The guide text an agent wrote into `knowledge` instead of a path, which every
// path matcher reads as a glob that matches nothing.
const GUIDE_PARAGRAPH =
  "House Sitter Guide: Guests are close friends looking after the home while the owners travel.";

const MANUAL_PATH = "knowledge/bosch-steam-oven.md";

function hostedManualResponse(url: string): Response {
  if (new URL(url).pathname === "/projects/acme/releases/release-1/files") {
    return new Response(
      JSON.stringify({
        data: [
          {
            id: "file-1",
            version_id: "version-1",
            path: MANUAL_PATH,
            content: [
              "---",
              "type: manual",
              "title: Bosch steam oven",
              "---",
              "",
              "Fill the steam tank before every steam program.",
            ].join("\n"),
            type: "file",
            size: 128,
            updated_at: "2026-12-18T00:00:00.000Z",
          },
        ],
        page_info: { self: null, first: null, next: null, prev: null },
        release_id: "release-1",
        release_version: "1",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  return new Response(JSON.stringify({ error: "unexpected request", url }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  });
}

/** Search one indexed knowledge file with the agent's own knowledge capability. */
function searchIndexedKnowledge(knowledge: AgentConfig["knowledge"], agentId: string) {
  const knowledgeTool = createAgentKnowledgeTool({
    id: agentId,
    system: "Answer from knowledge.",
    knowledge,
  });
  assertExists(knowledgeTool, "an authored knowledge selector builds the search capability");

  return withMockFetch(
    (input: RequestInfo | URL) =>
      Promise.resolve(hostedManualResponse(input instanceof Request ? input.url : String(input))),
    () =>
      runWithRequestContext(
        {
          projectSlug: "acme",
          projectId: "project-1",
          token: "tenant-token",
          productionMode: true,
          releaseId: "release-1",
        },
        () => knowledgeTool.execute({ query: "steam" }),
      ),
  );
}

it("refuses an agent knowledge entry that matches no knowledge file", async () => {
  const error = await assertRejects(
    () => searchIndexedKnowledge([GUIDE_PARAGRAPH], "house_sitter_helper"),
    Error,
    'Agent "house_sitter_helper" has knowledge entries that match no knowledge file',
  );

  assertEquals(
    error.message.includes("House Sitter Guide: Guests are close friends"),
    true,
    "the refusal quotes the entry that matched nothing",
  );
});

it("refuses an agent knowledge glob that currently matches no knowledge file", async () => {
  await assertRejects(
    () => searchIndexedKnowledge(["knowledge/manuals/**"], "manual_helper"),
    Error,
    'Agent "manual_helper" has knowledge entries that match no knowledge file: "knowledge/manuals/**"',
  );
});

it("reports every unmatched agent knowledge entry at once", async () => {
  await assertRejects(
    () =>
      searchIndexedKnowledge([MANUAL_PATH, "knowledge/absent.md", "knowledge/gone/**"], "mixed"),
    Error,
    '"knowledge/absent.md", "knowledge/gone/**"',
  );
});

it("searches knowledge for agent selectors that match a file", async () => {
  const selectedAll = await searchIndexedKnowledge(true, "all_knowledge");
  const selectedPath = await searchIndexedKnowledge(MANUAL_PATH, "path_knowledge");
  const selectedGlob = await searchIndexedKnowledge(["knowledge/**/*.md"], "glob_knowledge");

  for (const result of [selectedAll, selectedPath, selectedGlob]) {
    assertEquals(result.returned, 1);
    assertEquals(result.data[0]?.path, MANUAL_PATH);
  }
});

it("keeps agent knowledge exclusions that match no knowledge file", async () => {
  const result = await searchIndexedKnowledge(
    { [MANUAL_PATH]: true, "knowledge/absent.md": false },
    "excluding_helper",
  );

  assertEquals(result.returned, 1);
  assertEquals(result.data[0]?.path, MANUAL_PATH);
});
