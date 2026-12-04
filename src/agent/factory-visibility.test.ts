import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createEphemeralAgent } from "./factory.ts";
import type { AgentConfig } from "./types.ts";
import { createRuntimeAgentFromMarkdownDefinition } from "./runtime/agent-markdown-adapter.ts";
import { parseRuntimeAgentMarkdownDefinition } from "./runtime/agent-definition.ts";
import { isAgentListed, resolveAgentVisibility } from "./visibility.ts";

describe("agent() visibility and listed", () => {
  it("defaults to account visibility and listed", () => {
    const helper = createEphemeralAgent({ id: "default-visibility", system: "Help." });
    assertEquals(helper.config.visibility, undefined);
    assertEquals(resolveAgentVisibility(helper.config), "account");
    assertEquals(isAgentListed(helper.config), true);
  });

  it("keeps project visibility and listed false from TypeScript config", () => {
    const helper = createEphemeralAgent({
      id: "project-sub-agent",
      system: "Help.",
      visibility: "project",
      listed: false,
    });
    assertEquals(helper.config.visibility, "project");
    assertEquals(helper.config.listed, false);
  });

  it("rejects an invalid visibility from TypeScript config", () => {
    const error = assertThrows(() =>
      createEphemeralAgent({
        id: "bad-visibility",
        system: "Help.",
        visibility: "hidden",
      } as unknown as AgentConfig)
    );
    assertStringIncludes(
      (error as Error).message,
      'Agent "bad-visibility" "visibility" must be "account" or "project"',
    );
  });

  it("rejects an invalid listed from TypeScript config", () => {
    const error = assertThrows(() =>
      createEphemeralAgent({
        id: "bad-listed",
        system: "Help.",
        listed: "no",
      } as unknown as AgentConfig)
    );
    assertStringIncludes(
      (error as Error).message,
      'Agent "bad-listed" "listed" must be true or false',
    );
  });

  it("carries Markdown visibility and listed onto the runtime agent", () => {
    const definition = parseRuntimeAgentMarkdownDefinition({
      id: "markdown-sub-agent",
      content: "---\nvisibility: project\nlisted: false\n---\nHelp.\n",
    });
    const runtimeAgent = createRuntimeAgentFromMarkdownDefinition(definition);
    assertEquals(runtimeAgent.config.visibility, "project");
    assertEquals(runtimeAgent.config.listed, false);
  });
});
