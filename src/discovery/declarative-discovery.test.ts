import "#veryfront/schemas/_test-setup.ts";
import { agentRegistry } from "#veryfront/agent/composition/composition.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import type { FileSystemAdapter } from "#veryfront/platform/adapters/base.ts";
import { registerSkill, skillRegistry, skillRegistryInternal } from "#veryfront/skill/registry.ts";
import { createSkillTestAdapter } from "#veryfront/skill/testing.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { toolRegistry } from "#veryfront/tool";
import { discoverProjectSkills } from "./declarative-discovery.ts";

const THROWING_MODULE = 'throw new Error("evaluated");\n';

function skillMarkdown(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\nInstructions.\n`;
}

const AGENT_MARKDOWN = "---\nname: Researcher\nskills: true\n---\nResearch.\n";

/** Skills in both places, next to code files that throw when evaluated. */
const PROJECT_FILES: Record<string, string> = {
  "/project/skills/triage/SKILL.md": skillMarkdown("triage", "Sort requests"),
  "/project/agents/researcher/AGENT.md": AGENT_MARKDOWN,
  "/project/agents/researcher/SKILL.md": skillMarkdown("researcher", "Research method"),
  "/project/agents/researcher/skills/cite/SKILL.md": skillMarkdown("cite", "Cite sources"),
  "/project/agents/researcher/tools/search.ts": THROWING_MODULE,
  "/project/agents/writer.ts": THROWING_MODULE,
  "/project/tools/send.ts": THROWING_MODULE,
};

function recordReads(files: Record<string, string>): { fs: FileSystemAdapter; reads: string[] } {
  const reads: string[] = [];
  const adapter = createSkillTestAdapter(files);
  return {
    reads,
    fs: {
      ...adapter,
      readFile: (path: string) => {
        reads.push(path);
        return adapter.readFile(path);
      },
    },
  };
}

function inProject<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
  return runWithCacheKeyContext(
    { projectId, mode: "production", versionId: "release-1" },
    operation,
  );
}

describe("discovery/declarative-discovery", () => {
  beforeEach(() => {
    skillRegistryInternal.clearAll();
  });

  it("returns the skills of a project whose code throws, without opening those files", async () => {
    const { fs, reads } = recordReads(PROJECT_FILES);

    const { skills, errors } = await discoverProjectSkills({ baseDir: "/project", fsAdapter: fs });

    assertEquals([...skills.keys()].sort(), ["researcher", "researcher--cite", "triage"]);
    assertEquals(skills.get("researcher--cite")?.ownerAgentId, "researcher");
    assertEquals(errors, []);
    assertEquals(reads.filter((path) => !path.endsWith(".md")), []);
  });

  it("registers no agent and no tool", async () => {
    await inProject("project-agents", async () => {
      await discoverProjectSkills({
        baseDir: "/project",
        fsAdapter: createSkillTestAdapter(PROJECT_FILES),
      });

      assertEquals(agentRegistry.get("researcher"), undefined);
      assertEquals(toolRegistry.get("researcher--search"), undefined);
      assertEquals(skillRegistry.get("triage")?.metadata.description, "Sort requests");
    });
  });

  it("keeps the skills of two projects apart, also when they run concurrently", async () => {
    const discover = (projectId: string, description: string, extra: string) =>
      inProject(projectId, () =>
        discoverProjectSkills({
          baseDir: "/project",
          fsAdapter: createSkillTestAdapter({
            "/project/skills/triage/SKILL.md": skillMarkdown("triage", description),
            [`/project/skills/${extra}/SKILL.md`]: skillMarkdown(extra, "Only here"),
          }),
        }));

    await Promise.all([
      discover("project-a", "First project", "alpha"),
      discover("project-b", "Second project", "beta"),
    ]);

    const visible = (projectId: string) =>
      inProject(
        projectId,
        async () =>
          [...skillRegistry.getAll()].map(([id, skill]) => [id, skill.metadata.description]).sort(),
      );
    assertEquals(await visible("project-a"), [["alpha", "Only here"], ["triage", "First project"]]);
    assertEquals(await visible("project-b"), [["beta", "Only here"], ["triage", "Second project"]]);
    assertEquals(await visible("project-c"), []);
  });

  it("drops a skill that was removed since the last discovery", async () => {
    await inProject("project-removed", async () => {
      await discoverProjectSkills({
        baseDir: "/project",
        fsAdapter: createSkillTestAdapter(PROJECT_FILES),
      });
      await discoverProjectSkills({
        baseDir: "/project",
        fsAdapter: createSkillTestAdapter({
          "/project/skills/kept/SKILL.md": skillMarkdown("kept", "Still here"),
        }),
      });

      assertEquals([...skillRegistry.getAll().keys()], ["kept"]);
    });
  });

  it("keeps the previous skills when the project's files cannot be listed", async () => {
    await inProject("project-unavailable", async () => {
      registerSkill("previous", {
        id: "previous",
        metadata: { name: "previous", description: "Last known good" },
        rootPath: "/project/skills/previous",
      });
      const fsAdapter: FileSystemAdapter = {
        ...createSkillTestAdapter(PROJECT_FILES),
        exists: () => Promise.reject(new Error("source unavailable")),
      };

      await assertRejects(
        () => discoverProjectSkills({ baseDir: "/project", fsAdapter }),
        Error,
        "source unavailable",
      );

      assertEquals([...skillRegistry.getAll().keys()], ["previous"]);
    });
  });

  it("reports an unreadable agent and an id used twice, and keeps the other skills", async () => {
    const { skills, errors } = await discoverProjectSkills({
      baseDir: "/project",
      fsAdapter: createSkillTestAdapter({
        "/project/skills/triage/SKILL.md": skillMarkdown("triage", "Sort requests"),
        "/project/agents/broken/AGENT.md": "---\nname: [unclosed\n---\nText.\n",
        "/project/agents/broken/SKILL.md": skillMarkdown("broken", "Never registered"),
        "/project/agents/twice/AGENT.md": AGENT_MARKDOWN,
        "/project/agents/twice/SKILL.md": skillMarkdown("twice", "First definition"),
        "/project/more-agents/twice/AGENT.md": AGENT_MARKDOWN,
        "/project/more-agents/twice/SKILL.md": skillMarkdown("twice", "Second definition"),
      }),
      agentDirs: ["agents", "more-agents"],
    });

    assertEquals([...skills.keys()].sort(), ["triage", "twice"]);
    assertEquals(skills.get("twice")?.metadata.description, "First definition");
    assertEquals(errors.map(({ file }) => file), [
      "/project/agents/broken/AGENT.md",
      "/project/more-agents/twice/AGENT.md",
    ]);
  });

  it("looks only in the configured directories", async () => {
    const { skills } = await discoverProjectSkills({
      baseDir: "",
      fsAdapter: createSkillTestAdapter({
        "skills/ignored/SKILL.md": skillMarkdown("ignored", "Default directory"),
        "knowhow/used/SKILL.md": skillMarkdown("used", "Configured directory"),
        "agents/researcher/AGENT.md": AGENT_MARKDOWN,
        "agents/researcher/SKILL.md": skillMarkdown("researcher", "Agents switched off"),
      }),
      skillDirs: ["knowhow"],
      agentDirs: [],
    });

    assertEquals([...skills.keys()], ["used"]);
  });
});
