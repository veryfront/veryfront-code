import { assertEquals } from "veryfront/testing/assert";
import * as agents from "veryfront/agent";
import * as skills from "veryfront/skill";
import * as tools from "veryfront/tool";
import * as prompts from "veryfront/prompt";
import * as resources from "veryfront/resource";

Deno.test("public registries share named lookup, enumeration and registration functions", () => {
  for (const [module, singular, plural] of [
    [agents, "Agent", "Agents"],
    [skills, "Skill", "Skills"],
    [tools, "Tool", "Tools"],
    [prompts, "Prompt", "Prompts"],
    [resources, "Resource", "Resources"],
  ] as const) {
    const exports = module as Record<string, unknown>;
    for (const name of [`get${singular}`, `getAll${plural}`, `register${singular}`]) {
      assertEquals(typeof exports[name], "function", name);
    }
    assertEquals(`${singular.toLowerCase()}Registry` in exports, false);
    const all = (exports[`getAll${plural}`] as () => unknown)();
    assertEquals(all instanceof Map, true);
    assertEquals((exports[`get${singular}`] as (id: string) => unknown)("missing-registry-contract"), undefined);
  }
});
