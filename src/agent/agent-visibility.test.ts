import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { agent } from "./factory.ts";
import { resolveAgentListed, resolveAgentVisibility } from "./agent-visibility.ts";
import { parseRuntimeAgentMarkdownDefinition } from "./runtime/agent-definition.ts";
import { createRuntimeAgentFromMarkdownDefinition } from "./runtime/agent-markdown-adapter.ts";
import { createRuntimeAgentDefinitionFromAgent } from "./project/agent-runtime.ts";

function parseMarkdown(frontmatter: string) {
  return parseRuntimeAgentMarkdownDefinition({
    id: "helper",
    content: `---\nname: Helper\n${frontmatter}---\nHelp.\n`,
  });
}

describe("agent visibility and listed", () => {
  it("defaults to account and listed when a Markdown agent sets neither", () => {
    const definition = parseMarkdown("");
    assertEquals(definition.visibility, undefined);
    assertEquals(definition.listed, undefined);
    assertEquals(resolveAgentVisibility(definition), "account");
    assertEquals(resolveAgentListed(definition), true);
  });

  it("reads both visibility values and listed from Markdown frontmatter", () => {
    assertEquals(parseMarkdown("visibility: account\n").visibility, "account");
    const definition = parseMarkdown("visibility: project\nlisted: false\n");
    assertEquals(definition.visibility, "project");
    assertEquals(definition.listed, false);
    assertEquals(resolveAgentListed(definition), false);
  });

  it("rejects any other Markdown visibility or listed value", () => {
    assertThrows(
      () => parseMarkdown("visibility: hidden\n"),
      Error,
      'Agent "helper" "visibility" must be "account" or "project".',
    );
    assertThrows(
      () => parseMarkdown('listed: "no"\n'),
      Error,
      'Agent "helper" "listed" must be true or false.',
    );
  });

  it("carries the Markdown values onto the runtime agent config", () => {
    const runtimeAgent = createRuntimeAgentFromMarkdownDefinition(
      parseMarkdown("visibility: project\nlisted: false\n"),
    );
    assertEquals(runtimeAgent.config.visibility, "project");
    assertEquals(runtimeAgent.config.listed, false);
  });

  it("accepts both values on a TypeScript agent and serializes them", async () => {
    const codeAgent = agent({
      id: "vis-code-agent",
      system: "Help.",
      model: "openai/gpt-5.4",
      visibility: "project",
      listed: false,
    });
    assertEquals(codeAgent.config.visibility, "project");
    assertEquals(resolveAgentVisibility(codeAgent.config), "project");
    const definition = await createRuntimeAgentDefinitionFromAgent(codeAgent);
    assertEquals(definition.visibility, "project");
    assertEquals(definition.listed, false);

    const defaultAgent = agent({ id: "vis-default-agent", system: "Help." });
    assertEquals(resolveAgentVisibility(defaultAgent.config), "account");
    const defaultDefinition = await createRuntimeAgentDefinitionFromAgent(defaultAgent);
    assertEquals("visibility" in defaultDefinition, false);
    assertEquals("listed" in defaultDefinition, false);
  });

  it("rejects any other TypeScript visibility or listed value", () => {
    assertThrows(
      () =>
        agent({
          id: "vis-bad-agent",
          system: "Help.",
          visibility: "hidden" as never,
        }),
      Error,
      'Agent "vis-bad-agent" "visibility" must be "account" or "project".',
    );
    assertThrows(
      () =>
        agent({
          id: "vis-bad-listed-agent",
          system: "Help.",
          listed: "false" as never,
        }),
      Error,
      'Agent "vis-bad-listed-agent" "listed" must be true or false.',
    );
  });
  it("ignores an inherited visibility or listed and freezes the own values", () => {
    const inherited = Object.create({ visibility: "project", listed: false });
    Object.assign(inherited, { id: "vis-inherited-agent", system: "Help." });
    const inheritedAgent = agent(inherited);
    assertEquals(inheritedAgent.config.visibility, undefined);
    assertEquals(inheritedAgent.config.listed, undefined);
    assertEquals(resolveAgentVisibility(inheritedAgent.config), "account");

    const ownAgent = agent({
      id: "vis-frozen-agent",
      system: "Help.",
      visibility: "project",
      listed: false,
    });
    const config = ownAgent.config as { visibility?: string; listed?: boolean };
    assertThrows(() => {
      config.visibility = "account";
    }, TypeError);
    assertThrows(() => {
      config.listed = true;
    }, TypeError);
    assertEquals(ownAgent.config.visibility, "project");
  });

  it("ignores a polluted Object.prototype for omitted fields", () => {
    const proto = Object.prototype as { visibility?: string; listed?: boolean };
    proto.visibility = "project";
    proto.listed = false;
    try {
      const polluted = agent({ id: "vis-polluted-agent", system: "Help." });
      assertEquals(
        Object.getOwnPropertyDescriptor(polluted.config, "visibility")?.value,
        undefined,
      );
      assertEquals(Object.keys(polluted.config).includes("visibility"), false);
      assertEquals(Object.keys(polluted.config).includes("listed"), false);
    } finally {
      delete proto.visibility;
      delete proto.listed;
    }
  });

  it("pins omitted fields and ignores non-enumerable ones", () => {
    const hidden = { id: "vis-hidden-agent", system: "Help." };
    Object.defineProperty(hidden, "listed", { value: false });
    const hiddenAgent = agent(hidden);
    assertEquals(hiddenAgent.config.listed, undefined);
    const config = hiddenAgent.config as { visibility?: string };
    assertThrows(() => {
      config.visibility = "project";
    }, TypeError);
    assertEquals(Object.keys(hiddenAgent.config).includes("listed"), false);
  });

  it("rejects a visibility getter next to an eager-loading option", () => {
    let reads = 0;
    const config = { id: "vis-eager-getter-agent", system: "Help.", eagerTools: [] };
    Object.defineProperty(config, "visibility", {
      enumerable: true,
      get: () => (reads++, "account"),
    });
    assertThrows(() => agent(config), Error, '"visibility" must be a plain value.');
    assertEquals(reads, 0);
  });

  it("rejects a visibility getter instead of running it", () => {
    let reads = 0;
    const config = { id: "vis-getter-agent", system: "Help." };
    Object.defineProperty(config, "visibility", {
      enumerable: true,
      get: () => (reads++, "account"),
    });
    assertThrows(() => agent(config), Error, '"visibility" must be a plain value.');
    assertEquals(reads, 0);
  });
});
