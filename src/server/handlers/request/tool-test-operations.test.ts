import "#veryfront/schemas/_test-setup.ts";
import { loadWorkerAgentModule } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { toolTestAdmissionError, toolTestDeclarationError } from "./tool-test-operations.ts";

describe("isolated tool integration declarations", () => {
  it("admits a signed caller only on a configured project runner", async () => {
    const shared = { prepareHostedConfigContext: () => ({}), config: {} };
    const operations = ["github__list_issues"];
    try {
      await withEnv({
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_AGENTS: "1",
        WORKER_ISOLATION_PROCESS: "1",
        WORKER_ISOLATION_PROCESS_LAUNCHER: "/runner",
      }, async () => {
        await __resetPoolForTests();
        assertEquals(toolTestAdmissionError(shared, operations, "caller"), undefined);
        assertEquals(
          toolTestAdmissionError(shared, operations, " "),
          "Tool integration operations require a signed caller or run creator.",
        );
        assertEquals(
          toolTestAdmissionError(
            { ...shared, allowHostProjectCodeExecution: true },
            operations,
            "caller",
          ),
          "Tool integration operations require an isolated project process.",
        );
        assertEquals(
          toolTestAdmissionError({ ...shared, config: undefined }, operations, "caller"),
          "Tool integration operations require an isolated project process.",
        );
      });
    } finally {
      await __resetPoolForTests();
    }
  });

  it("allows only a subset of admitted names and grants no connection by itself", async () => {
    const read = "github__list_issues";
    const write = "github__create_issue";
    const loaded = await loadWorkerAgentModule(async (work) => {
      if (work.op !== "describe-module") throw new Error("Unexpected execution");
      return {
        items: [{
          kind: "tool",
          exportNames: ["search"],
          tool: {
            description: "Search",
            parameters: {},
            parsesInput: true,
            delegatedIntegrationTools: [read],
            unsupported: [],
          },
        }],
      };
    });
    const search = loaded.search as Tool;
    assertEquals(toolTestDeclarationError(search, [read, write]), undefined);
    assertEquals(toolTestDeclarationError(search, [read]), undefined);
    for (const admitted of [undefined, [], [write], ["github__*"]]) {
      assertEquals(
        toolTestDeclarationError(search, admitted),
        "Tool integration operations changed. Start a new test.",
      );
    }
    await assertRejects(() => search.execute({}, {}), Error, "delegatedIntegrationTools");
  });
});
