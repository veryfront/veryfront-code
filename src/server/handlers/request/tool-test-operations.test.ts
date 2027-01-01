import "#veryfront/schemas/_test-setup.ts";
import { loadWorkerAgentModule } from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import { toolTestDeclarationError } from "./tool-test-operations.ts";

describe("isolated tool integration declarations", () => {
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
