import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "veryfront/testing/assert";
import * as agents from "veryfront/agent";
import * as skills from "veryfront/skill";
import * as tools from "veryfront/tool";
import * as prompts from "veryfront/prompt";
import { defineSchema } from "veryfront/schemas";
import * as resources from "veryfront/resource";

Deno.test("public registries share named lookup, enumeration and registration functions", () => {
  for (
    const [module, singular, plural] of [
      [agents, "Agent", "Agents"],
      [skills, "Skill", "Skills"],
      [tools, "Tool", "Tools"],
      [prompts, "Prompt", "Prompts"],
      [resources, "Resource", "Resources"],
    ] as const
  ) {
    const exports = module as Record<string, unknown>;
    for (const name of [`get${singular}`, `getAll${plural}`, `register${singular}`]) {
      assertEquals(typeof exports[name], "function", name);
    }
    assertEquals(`${singular.toLowerCase()}Registry` in exports, false);
    const all = (exports[`getAll${plural}`] as () => unknown)();
    assertEquals(all instanceof Map, true);
    assertEquals(
      (exports[`get${singular}`] as (id: string) => unknown)("missing-registry-contract"),
      undefined,
    );
  }
});

Deno.test("named registry functions preserve registration and return snapshots", () => {
  const value = prompts.prompt({ id: "named-registry", description: "Greeting", content: "Hi" });
  prompts.registerPrompt(value.id, value);
  assertEquals(prompts.getPrompt(value.id)?.id, value.id);
  const snapshot = prompts.getAllPrompts();
  assertEquals(snapshot.get(value.id)?.id, value.id);
  snapshot.clear();
  assertEquals(prompts.getPrompt(value.id)?.id, value.id);
});

Deno.test("named tool registration uses the tool registry", () => {
  const value = tools.tool({
    id: "named-tool-registry",
    description: "Echo",
    inputSchema: defineSchema((v) => v.object({ message: v.string() }))(),
    execute: ({ message }) => message,
  });
  tools.registerTool(value.id, value);
  assertEquals(tools.getTool(value.id)?.id, value.id);
  assertEquals(tools.getAllTools().get(value.id)?.id, value.id);
});

Deno.test("named resource registration uses the resource registry", () => {
  const value = resources.resource({
    pattern: "docs/:section",
    description: "Documentation",
    paramsSchema: defineSchema((v) => v.object({ section: v.string() }))(),
    load: ({ section }) => section,
  });
  resources.registerResource("named-resource-registry", value);
  assertEquals(resources.getResource("named-resource-registry")?.pattern, "docs/:section");
  assertEquals(
    resources.getAllResources().get("named-resource-registry")?.pattern,
    "docs/:section",
  );
});
