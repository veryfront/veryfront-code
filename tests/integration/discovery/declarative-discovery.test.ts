import "#veryfront/schemas/_test-setup.ts";
import { skillRegistryInternal } from "#veryfront/skill/registry.ts";
import { createSkillTestAdapter } from "#veryfront/skill/testing.ts";
import { snapshotWorkerSkillCatalog } from "#veryfront/skill/worker-catalog.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { discoverProjectSkills } from "#veryfront/discovery/declarative-discovery.ts";
import { discoverAll } from "#veryfront/discovery";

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
