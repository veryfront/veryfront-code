import "#veryfront/schemas/_test-setup.ts";
import { agentRegistry, getAgent, getAllAgentIds } from "#veryfront/agent/composition/index.ts";
import { discoverAll } from "#veryfront/discovery";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { HandlerContext } from "#veryfront/types";
import { stop as stopEsbuild } from "veryfront/extensions/bundler";
import { listRuntimeAgents } from "./control-plane.ts";

const release = {
  projectDir: "/project",
  projectId: "project-one",
  releaseId: "release-one",
  resolvedEnvironment: "production",
} as HandlerContext;

async function discoverRelease(extraFiles: Record<string, string> = {}, path?: string) {
  const adapter = createMockAdapter();
  const files = {
    "agents/sales.ts": `import { agent } from "veryfront/agent";
      const share = () => "account";
      export default agent({ id: "seller", visibility: share(), system: "Sell." });`,
    "agents/helper.md": "---\nname: Helper\nlisted: false\n---\nHelp.",
    ...extraFiles,
  };
  for (const [file, body] of Object.entries(files)) {
    await adapter.fs.writeFile(`/project/${file}`, body);
  }
  const discovery = await discoverAll({
    baseDir: release.projectDir,
    allowHostProjectCodeExecution: true,
    fsAdapter: adapter.fs,
    ...(path ? { agentEntrypoint: { path } } : {}),
  });
  return {
    ensureProjectDiscovery: async () => discovery,
    getAgent: (id: string) => discovery.agents.get(id),
    getAllAgentIds: () => [...discovery.agents.keys()],
  };
}

describe("release agent sharing manifest", () => {
  afterEach(() => agentRegistry.clear());
  afterAll(() => stopEsbuild());

  it("binds evaluated definitions to their release and exact source paths", async () => {
    const deps = await discoverRelease();
    assertEquals((await deps.ensureProjectDiscovery()).errors, []);
    const response = await listRuntimeAgents(release, { ...deps, getAgent, getAllAgentIds });
    assertEquals(response.agents.length, 2);
    assertEquals(response.agent_sharing_manifest, {
      version: 1,
      project_id: "project-one",
      release_id: "release-one",
      agents: [
        { id: "helper", source_path: "agents/helper.md", visibility: null, listed: false },
        { id: "seller", source_path: "agents/sales.ts", visibility: "account", listed: true },
      ],
    });
  });

  it("keeps omitted factory values distinct from inherited settings", async () => {
    const deps = await discoverRelease({
      "agents/own.ts": `import { agent } from "veryfront/agent";
        const config = Object.create({ visibility: "account", listed: false });
        export default agent(Object.assign(config, { id: "own", system: "Own." }));`,
    });
    const response = await listRuntimeAgents(release, deps);
    assertEquals(response.agent_sharing_manifest?.agents.find(({ id }) => id === "own"), {
      id: "own",
      source_path: "agents/own.ts",
      visibility: null,
      listed: true,
    });
  });

  it("omits a manifest for previews, missing releases and incomplete registry reads", async () => {
    const deps = await discoverRelease();
    for (
      const ctx of [{ ...release, resolvedEnvironment: "preview" as const }, {
        ...release,
        releaseId: undefined,
      }]
    ) {
      assertEquals((await listRuntimeAgents(ctx, deps)).agent_sharing_manifest, undefined);
    }
    const partial = await listRuntimeAgents(release, { ...deps, getAllAgentIds: () => ["seller"] });
    assertEquals(partial.agents.length, 1);
    assertEquals(partial.agent_sharing_manifest, undefined);
  });

  it("keeps successful listings without a manifest on targeted or failed discovery", async () => {
    const targeted = await discoverRelease({}, "agents/helper.md");
    const broken = await discoverRelease({ "agents/bad.ts": "throw new Error('cannot load');" });
    for (const deps of [targeted, broken]) {
      const response = await listRuntimeAgents(release, deps);
      assertEquals(response.agents.some(({ id }) => id === "helper"), true);
      assertEquals(response.agent_sharing_manifest, undefined);
    }
  });

  it("withholds the manifest when two modules register the same agent ID", async () => {
    const deps = await discoverRelease({
      "agents/other.ts": `import { agent } from "veryfront/agent";
        export default agent({ id: "seller", visibility: "project", system: "Private." });`,
    });
    const response = await listRuntimeAgents(release, deps);
    assertEquals(response.agents.length, 2);
    assertEquals(response.agent_sharing_manifest, undefined);
  });

  it("does not mistake a replacement config for a factory snapshot", async () => {
    const deps = await discoverRelease();
    const seller = deps.getAgent("seller")!;
    Object.defineProperty(seller, "config", {
      value: Object.freeze({ ...seller.config, visibility: "project", listed: true }),
    });
    const response = await listRuntimeAgents(release, deps);
    assertEquals(response.agent_sharing_manifest, undefined);
  });
});
