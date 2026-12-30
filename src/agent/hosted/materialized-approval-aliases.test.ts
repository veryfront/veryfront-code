import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { role } from "#veryfront/tool/approval.ts";
import { AgentRuntime } from "../runtime/index.ts";
import { createPreparedHostedRuntimeAgent } from "./default-chat-runtime.ts";

it("accepts private approval bindings only through hosted runtime construction", () => {
  const sourceIntegrationPolicy = { schemaVersion: 1, mode: "unrestricted" } as const;
  const rule = {
    tools: ["persona__add_*", ...Array.from({ length: 99 }, (_, i) => `synthetic_${i}`)],
    serverResolvedAliases: ["persona__create_list_item"],
    approvers: [role("admin")],
  };
  assertThrows(
    () =>
      new AgentRuntime("authored", { system: "Synthetic task", tools: {}, toolApproval: [rule] }),
    Error,
    "serverResolvedAliases is private hosted metadata",
  );
  const runtime = createPreparedHostedRuntimeAgent({
    options: {
      projectId: "project",
      instructions: "Synthetic task",
      model: "test/synthetic",
      toolApproval: [rule],
    },
    taskContext: { projectId: "project", branchId: null },
    toolAssembly: {
      sourceIntegrationPolicy,
      runtimeTools: {},
      remoteToolSources: [],
      localToolNames: [],
      remoteToolNames: [],
      providerToolNames: [],
      availableToolNames: [],
      modelVisibleToolNames: [],
      toolLoadingMode: "eager",
      compatibleRemoteToolNames: [],
      systemInstructions: "Synthetic task",
    },
    modelId: "test/synthetic",
    sourceIntegrationPolicy,
  }, {});
  assertEquals(typeof runtime.generate, "function");
});
