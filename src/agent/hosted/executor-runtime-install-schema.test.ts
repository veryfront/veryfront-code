import "#veryfront/schemas/_test-setup.ts";
import { assert } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getExecutorRuntimeInstallSchema } from "./executor-runtime-install-schema.ts";

const install = {
  version: 1,
  owner: { scopeKind: "global", serviceName: "veryfront-agent" },
  source: { type: "release", releaseId: "release-1" },
  root: "project",
  binding: { allocationId: "allocation", invocationId: "invocation", generation: 1 },
  grant: {
    agentId: "coder",
    defaultModelId: "model",
    maxSteps: 3,
    models: [{ id: "model", maxOutputTokens: 100, providerToolNames: [] }],
    allowedToolNames: ["lookup"],
    hostToolFacadeIds: ["facade"],
    remoteToolSourceIds: ["remote"],
    execution: { kind: "ephemeral", projectId: null },
  },
  capabilities: { persistence: {} },
};

describe("executor installation grants", () => {
  it("checks platform sources and host tools against distinct grants", () => {
    const schema = getExecutorRuntimeInstallSchema();
    const tool = { sourceId: "facade", toolName: "lookup" };
    const input = { ...install, platformToolSourceIds: ["remote"], platformHostTools: [tool] };
    assert(schema.safeParse(input).success);
    assert(!schema.safeParse({ ...input, platformToolSourceIds: ["facade"] }).success);
    for (const extra of [{ ...tool, sourceId: "remote" }, { ...tool, toolName: "edit" }]) {
      assert(!schema.safeParse({ ...input, platformHostTools: [tool, extra] }).success);
    }
  });
  it("admits aliases only once per source and tool, for the granted agent", () => {
    const schema = getExecutorRuntimeInstallSchema();
    const alias = {
      sourceId: "facade",
      toolName: "lookup",
      ownerAgentId: "coder",
      shortName: "find",
    };
    assert(schema.safeParse({ ...install, hostToolAliases: [alias] }).success);
    for (
      const change of [{ ownerAgentId: "other" }, { sourceId: "remote" }, { toolName: "edit" }]
    ) {
      assert(!schema.safeParse({ ...install, hostToolAliases: [{ ...alias, ...change }] }).success);
    }
    assert(
      !schema.safeParse({ ...install, hostToolAliases: [alias, { ...alias, shortName: "other" }] })
        .success,
    );
  });
});
