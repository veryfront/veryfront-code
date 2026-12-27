import "#veryfront/schemas/_test-setup.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import {
  createAdapter,
  getAdapterTestTransport,
} from "#veryfront/platform/adapters/fs/veryfront/adapter.test-helpers.ts";
import { FSAdapterWrapper } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { makeTempDir, mkdir, remove, writeTextFile } from "#veryfront/platform/compat/fs.ts";
import { symlink } from "node:fs/promises";
import { skillRegistry, skillRegistryInternal } from "#veryfront/skill/registry.ts";
import { createSkillTestAdapter } from "#veryfront/skill/testing.ts";
import { snapshotWorkerSkillCatalog } from "#veryfront/skill/worker-catalog.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { discoverProjectSkills } from "#veryfront/discovery/declarative-discovery.ts";
import { discoverAll } from "#veryfront/discovery";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";

const EVALUATED_MARKER = "__declarativeDiscoveryEvaluated";
const THROWING_MODULE = `globalThis.${EVALUATED_MARKER} = true;\nthrow new Error("evaluated");\n`;

function skillMarkdown(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\nInstructions.\n`;
}

const PROJECT_FILES: Record<string, string> = {
  "/project/skills/triage/SKILL.md": skillMarkdown("triage", "Sort requests"),
  "/project/agents/researcher/AGENT.md": "---\nname: Researcher\nskills: true\n---\nResearch.\n",
  "/project/agents/researcher/SKILL.md": skillMarkdown("researcher", "Research method"),
  "/project/agents/researcher/skills/cite/SKILL.md": skillMarkdown("cite", "Cite sources"),
  "/project/agents/researcher/tools/search.ts": THROWING_MODULE,
  "/project/agents/writer.ts": THROWING_MODULE,
  "/project/tools/send.ts": THROWING_MODULE,
};

describe("declarative and full discovery of one project", () => {
  const reset = () => {
    skillRegistryInternal.clearAll();
    Reflect.deleteProperty(globalThis, EVALUATED_MARKER);
  };
  beforeEach(reset);
  afterEach(reset);
  afterAll(() => stopEsbuild());

  it("describe the same skill catalog, and only full discovery evaluates code", async () => {
    const config = { baseDir: "/project", fsAdapter: createSkillTestAdapter(PROJECT_FILES) };

    const { errors } = await discoverProjectSkills(config);
    const declarative = snapshotWorkerSkillCatalog();
    assertEquals(errors, []);
    assertEquals(declarative?.map(({ id }) => id), ["researcher", "researcher--cite", "triage"]);
    assertEquals(Reflect.has(globalThis, EVALUATED_MARKER), false);

    skillRegistryInternal.clearAll();
    await discoverAll({ ...config, allowHostProjectCodeExecution: true });
    assertEquals(snapshotWorkerSkillCatalog(), declarative);
    assertEquals(Reflect.has(globalThis, EVALUATED_MARKER), true);
  });
});

describe("declarative discovery of a source that stops answering", () => {
  beforeEach(() => skillRegistryInternal.clearAll());
  afterEach(() => skillRegistryInternal.clearAll());

  it("keeps the previous skills when the hosted file listing fails", async () => {
    const adapter = createAdapter({
      veryfront: {
        apiBaseUrl: "https://api.example.com",
        apiToken: "test-token",
        projectSlug: "test-project",
        contentSource: { type: "branch", branch: "main" },
        cache: { enabled: true },
      },
    });
    const { client } = adapter as unknown as { client: Record<string, unknown> };
    const unavailable = () => Promise.reject(new Error("503 upstream"));
    Object.assign(client, {
      initialize: () => Promise.resolve(),
      getProjectSlug: () => "test-project",
      getProjectId: () => "project-123",
      getCachedProject: () => ({ provider: "veryfront", layout: "default" }),
      listAllFiles: () =>
        Promise.resolve([{
          path: "skills/triage/SKILL.md",
          version_id: "1",
          content: skillMarkdown("triage", "Sort requests"),
        }]),
      getFile: unavailable,
      getFileContent: unavailable,
      searchFiles: unavailable,
    });

    try {
      await runWithCacheKeyContext(
        { projectId: "project-123", mode: "production", versionId: "release-1" },
        async () => {
          await adapter.initialize();
          const config = { baseDir: "", fsAdapter: new FSAdapterWrapper(adapter) };
          await discoverProjectSkills(config);
          assertEquals([...skillRegistry.getAll().keys()], ["triage"]);

          client.listAllFiles = unavailable;
          getAdapterTestTransport(adapter).poke({
            branchName: "main",
            changedPaths: ["skills/triage/SKILL.md"],
          });

          await assertRejects(() => discoverProjectSkills(config), DiscoveryUnavailableError);
          assertEquals([...skillRegistry.getAll().keys()], ["triage"]);
        },
      );
    } finally {
      adapter.dispose();
    }
  });

  it("does not take an unreadable local file for a missing one", async () => {
    const baseDir = await makeTempDir({ prefix: "vf-declarative-discovery-" });
    try {
      await mkdir(`${baseDir}/skills/triage`, { recursive: true });
      await writeTextFile(
        `${baseDir}/skills/triage/SKILL.md`,
        skillMarkdown("triage", "Sort requests"),
      );
      await mkdir(`${baseDir}/agents/researcher`, { recursive: true });
      // A link to itself cannot be resolved, whoever runs the test.
      await symlink("AGENT.md", `${baseDir}/agents/researcher/AGENT.md`);

      await assertRejects(() => discoverProjectSkills({ baseDir }), DiscoveryUnavailableError);
    } finally {
      await remove(baseDir, { recursive: true });
    }
  });
});
