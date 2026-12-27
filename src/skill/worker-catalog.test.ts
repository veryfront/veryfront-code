import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { skillRegistryInternal } from "./registry.ts";
import type { Skill } from "./types.ts";
import {
  applyWorkerSkillCatalog,
  snapshotWorkerSkillCatalog,
  type WorkerSkillCatalogEntry,
  workerSkillCatalogIdentity,
} from "./worker-catalog.ts";

const UNAVAILABLE_SKILLS = "configured skills are not available";

function projectSkill(id: string, extra: Partial<Skill> = {}): Skill {
  return {
    id,
    metadata: { name: id, description: `Skill ${id}`, license: "MIT" },
    rootPath: `/project/skills/${id}`,
    ...extra,
  };
}

function catalogEntry(
  id: string,
  extra: Partial<WorkerSkillCatalogEntry> = {},
): WorkerSkillCatalogEntry {
  return { id, name: id, description: `Skill ${id}`, ...extra };
}

describe("worker skill catalog", () => {
  beforeEach(() => {
    skillRegistryInternal.clearAll();
    applyWorkerSkillCatalog(undefined);
  });
  afterEach(() => {
    applyWorkerSkillCatalog(undefined);
    skillRegistryInternal.clearAll();
  });

  it("describes registered skills by id without their files", () => {
    skillRegistryInternal.register("plan", projectSkill("plan"));
    skillRegistryInternal.register(
      "writer--cite",
      projectSkill("writer--cite", {
        metadata: {
          name: "cite",
          displayName: "Cite",
          description: "Cite sources",
          allowedTools: ["read_file"],
        },
        ownerAgentId: "writer",
        shortName: "cite",
      }),
    );

    assertEquals(snapshotWorkerSkillCatalog(), [
      { id: "plan", name: "plan", description: "Skill plan" },
      {
        id: "writer--cite",
        name: "cite",
        displayName: "Cite",
        description: "Cite sources",
        allowedTools: ["read_file"],
        ownerAgentId: "writer",
        shortName: "cite",
      },
    ]);
  });

  it("describes a project without skills as no catalog", () => {
    assertEquals(snapshotWorkerSkillCatalog(), undefined);
    assertEquals(workerSkillCatalogIdentity(undefined), workerSkillCatalogIdentity([]));
  });

  it("gives equal catalogs one identity and different catalogs another", () => {
    const first = [catalogEntry("plan")];
    assertEquals(workerSkillCatalogIdentity(first), workerSkillCatalogIdentity([{ ...first[0]! }]));
    assertEquals(
      workerSkillCatalogIdentity(first) ===
        workerSkillCatalogIdentity([catalogEntry("plan", { ownerAgentId: "writer" })]),
      false,
    );
  });

  it("registers a catalog so selectors resolve with the owner rule", () => {
    applyWorkerSkillCatalog([
      catalogEntry("plan"),
      catalogEntry("writer--cite", { ownerAgentId: "writer", shortName: "cite" }),
    ]);

    const writer = skillRegistryInternal.resolveSelectorForAgent(["plan", "cite"], {
      agentId: "writer",
    });
    assertEquals([...writer.allowedSkillIds].sort(), ["plan", "writer--cite"]);
    assertThrows(
      () => skillRegistryInternal.resolveSelectorForAgent(["writer--cite"], { agentId: "editor" }),
      Error,
      UNAVAILABLE_SKILLS,
    );
    assertThrows(
      () => skillRegistryInternal.resolveSelectorForAgent(["missing"], { agentId: "writer" }),
      Error,
      UNAVAILABLE_SKILLS,
    );
  });

  it("replaces the previous catalog and keeps skills the project registered", () => {
    skillRegistryInternal.register("own", projectSkill("own"));
    applyWorkerSkillCatalog([catalogEntry("plan"), catalogEntry("review")]);
    const registered = skillRegistryInternal.get("plan");

    applyWorkerSkillCatalog([catalogEntry("plan"), catalogEntry("review")]);
    assertEquals(skillRegistryInternal.get("plan") === registered, true);

    applyWorkerSkillCatalog([
      catalogEntry("draft"),
      catalogEntry("plan", { description: "Updated" }),
    ]);
    assertEquals(skillRegistryInternal.getAllIds().sort(), ["draft", "own", "plan"]);
    assertEquals(skillRegistryInternal.get("plan")?.metadata.description, "Updated");

    applyWorkerSkillCatalog(undefined);
    assertEquals(skillRegistryInternal.getAllIds(), ["own"]);
  });

  it("applies a catalog again after a registration failed", () => {
    const conflicting = [
      catalogEntry("writer--a", { ownerAgentId: "writer", shortName: "cite" }),
      catalogEntry("writer--b", { ownerAgentId: "writer", shortName: "cite" }),
    ];
    assertThrows(() => applyWorkerSkillCatalog(conflicting), TypeError, "short name");
    assertThrows(() => applyWorkerSkillCatalog(conflicting), TypeError, "short name");

    applyWorkerSkillCatalog([catalogEntry("plan")]);
    assertEquals(skillRegistryInternal.getAllIds(), ["plan"]);
  });

  it("refuses file access for a catalog skill", async () => {
    applyWorkerSkillCatalog([catalogEntry("plan")]);
    const skill = skillRegistryInternal.get("plan")!;
    assertEquals(skill.rootPath.startsWith("/"), false);
    await assertRejects(
      () => skill.fsAdapter!.readFile(`${skill.rootPath}/SKILL.md`),
      Error,
      "not available",
    );
  });
});
