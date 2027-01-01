import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
// The worker script reads Deno.* at import, so this file runs on Deno only.
import { snapshotWorkerRequest } from "./worker-script.ts";
import { WORKER_SKILL_CATALOG_MAX_ENTRIES } from "#veryfront/skill/limits.ts";
import type { WorkerSkillCatalogEntry } from "#veryfront/skill/worker-catalog.ts";

const TEST_SOURCE_INTEGRATION_POLICY = { schemaVersion: 1, mode: "unrestricted" } as const;

const KNOWN_SKILL: WorkerSkillCatalogEntry = {
  id: "known",
  name: "known",
  description: "A project skill",
};

describe("worker request skill catalog validation", () => {
  function inspectRequest(skills: unknown): Record<string, unknown> {
    return {
      type: "inspect-api-route-methods",
      id: "catalog",
      module: { source: "export function GET() {}", sha256: "a".repeat(64) },
      modulePath: "/project/app/api/route.ts",
      projectDir: "/project",
      sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
      skills,
    };
  }

  function assertRejected(skills: unknown): void {
    assertThrows(
      () => snapshotWorkerRequest(inspectRequest(skills)),
      TypeError,
      "Invalid worker request skills",
    );
  }

  it("keeps the 1 MiB projectEnv limit independent of the catalog", () => {
    const request = {
      ...inspectRequest([KNOWN_SKILL]),
      projectEnv: { A: "é".repeat(256 * 1024), B: "x".repeat(512 * 1024 - 2) },
    };
    assertEquals(snapshotWorkerRequest(request).skills?.[0]?.id, "known");
    request.projectEnv.B += "x";
    assertThrows(() => snapshotWorkerRequest(request), TypeError, "projectEnv");
  });

  it("detaches a valid catalog from the request that carried it", () => {
    const allowedTools = ["read_file"];
    const skills = [
      { id: "alpha", name: "alpha", description: "First", allowedTools },
      {
        id: "writer--cite",
        name: "cite",
        displayName: "Cite",
        description: "Second",
        ownerAgentId: "writer",
        shortName: "cite",
      },
    ];
    const snapshot = snapshotWorkerRequest(inspectRequest(skills));
    skills[0]!.description = "changed";
    allowedTools.push("write_file");

    assert(snapshot.type === "inspect-api-route-methods");
    assertEquals(snapshot.skills?.length, 2);
    assertEquals({ ...snapshot.skills![0] }, {
      id: "alpha",
      name: "alpha",
      description: "First",
      allowedTools: ["read_file"],
    });
    assertEquals(snapshot.skills![1]!.ownerAgentId, "writer");
    assert(Object.isFrozen(snapshot.skills));
    assert(Object.isFrozen(snapshot.skills![0]));
  });

  it("accepts the catalog on every request kind that loads a project module", () => {
    const skills = [KNOWN_SKILL];
    const request = { url: "http://localhost/", method: "GET", headers: [], body: null };
    const head = {
      id: "kinds",
      module: { source: "export function GET() {}", sha256: "a".repeat(64) },
      modulePath: "/project/app/api/route.ts",
      sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
      skills,
    };
    const requests = [
      {
        ...head,
        type: "execute-app-route",
        method: "GET",
        request,
        params: {},
        projectDir: "/project",
        applicationIdentity: null,
      },
      {
        ...head,
        type: "execute-pages-route",
        method: "GET",
        context: { ...request, params: {}, cookies: {} },
        projectDir: "/project",
        applicationIdentity: null,
      },
      {
        ...head,
        type: "fetch-data",
        context: { params: {}, query: "", request, url: "http://localhost/" },
      },
      {
        type: "render-ssr",
        id: "kinds",
        pageModulePath: "/project/pages/index.tsx",
        layoutModulePaths: [],
        pageProps: {},
        layoutProps: [],
        delivery: "string",
        sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
        skills,
      },
    ];
    for (const candidate of requests) {
      const snapshot = snapshotWorkerRequest(candidate);
      assertEquals(snapshot.skills?.[0]?.id, "known", candidate.type);
    }
  });

  it("leaves the catalog out when the request carries none", () => {
    const { skills: _skills, ...request } = inspectRequest(undefined);
    assertEquals("skills" in snapshotWorkerRequest(request), false);
  });

  it("rejects entries with unexpected shapes or types", () => {
    assertRejected("known");
    assertRejected({ 0: KNOWN_SKILL });
    assertRejected([null]);
    assertRejected([{ id: "known", name: "known" }]);
    assertRejected([{ ...KNOWN_SKILL, id: 7 }]);
    assertRejected([{ ...KNOWN_SKILL, id: "" }]);
    assertRejected([{ ...KNOWN_SKILL, rootPath: "/project/skills/known" }]);
    assertRejected([{ ...KNOWN_SKILL, instructions: "Do the work." }]);
    assertRejected([{ ...KNOWN_SKILL, allowedTools: "read_file" }]);
    assertRejected([{ ...KNOWN_SKILL, allowedTools: [1] }]);
    assertRejected([{ ...KNOWN_SKILL, shortName: "known" }]);
  });

  it("rejects values beyond the size limits", () => {
    assertRejected([{ ...KNOWN_SKILL, id: "i".repeat(257) }]);
    assertRejected([{ ...KNOWN_SKILL, name: "n".repeat(257) }]);
    assertRejected([{ ...KNOWN_SKILL, description: "d".repeat(1_025) }]);
    assertRejected([{ ...KNOWN_SKILL, ownerAgentId: "writer", shortName: "s".repeat(65) }]);
    assertRejected([{ ...KNOWN_SKILL, allowedTools: Array.from({ length: 101 }, () => "tool") }]);
    assertRejected(
      Array.from({ length: WORKER_SKILL_CATALOG_MAX_ENTRIES + 1 }, (_, index) => ({
        ...KNOWN_SKILL,
        id: `skill-${String(index).padStart(5, "0")}`,
      })),
    );
    const largestEntry = {
      name: "n".repeat(256),
      description: "d".repeat(1_024),
      allowedTools: Array.from({ length: 100 }, () => "t".repeat(256)),
    };
    assertRejected(
      Array.from({ length: 200 }, (_, index) => ({
        ...largestEntry,
        id: `skill-${String(index).padStart(5, "0")}`,
      })),
    );
  });

  it("rejects repeated or unordered ids", () => {
    assertRejected([KNOWN_SKILL, { ...KNOWN_SKILL }]);
    assertRejected([{ ...KNOWN_SKILL, id: "beta" }, { ...KNOWN_SKILL, id: "alpha" }]);
  });
});
