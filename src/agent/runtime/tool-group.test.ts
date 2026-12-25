import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  appToolGroups,
  isPlatformResourceGroup,
  parseAppGroup,
  toolGroupPrefix,
} from "./tool-group.ts";

it("uses qualified resource groups only for platform tools with usable catalog metadata", () => {
  const discovery = { version: 1, type: "platform", domain: "projects", resource: "members" };
  assertEquals(
    toolGroupPrefix({ name: "veryfront__list_members", discovery }),
    "veryfront__projects__members__",
  );
  assertEquals(toolGroupPrefix({ name: "outlook__list_members", discovery }), "outlook__");
  assertEquals(
    toolGroupPrefix({ name: "list_members", discovery }),
    "veryfront__projects__members__",
  );
  for (const resource of ["bad/resource", "x".repeat(129), "Bad!", "", "bad__resource"]) {
    assertEquals(
      toolGroupPrefix({
        name: "veryfront__list_members",
        discovery: { ...discovery, resource },
      }),
      "veryfront__",
    );
  }
  assertEquals(isPlatformResourceGroup("veryfront__projects__members__"), true);
  assertEquals(isPlatformResourceGroup("outlook__projects__members__"), false);
});

it("derives group slugs from title-case and spaced catalog resource labels", () => {
  for (
    const [resource, slug] of [["Users", "users"], ["API keys", "api-keys"], [
      "MCP servers",
      "mcp-servers",
    ]]
  ) {
    assertEquals(
      toolGroupPrefix({
        name: "veryfront__list_items",
        discovery: { version: 1, type: "platform", domain: "identity-access", resource },
      }),
      `veryfront__identity-access__${slug}__`,
    );
  }
});

it("group navigation does not invoke metadata accessors", () => {
  let reads = 0;
  const tool = {
    name: "veryfront__list_members",
    get discovery() {
      reads++;
      throw new Error("must not run");
    },
  };
  assertEquals(toolGroupPrefix(tool), "veryfront__");
  assertEquals(reads, 0);
});

it("keeps case-sensitive server tool IDs on opposite sides of a range boundary", () => {
  const ids = [...Array.from({ length: 8 }, (_, i) => `A${i}_draft`), "Read_draft", "read_draft"];
  const groups = appToolGroups("docsportal", ids);
  assertEquals(groups.length, 2);
  for (const group of groups) {
    const matches = parseAppGroup(group.prefix)!;
    assertEquals(ids.filter((id) => matches(`docsportal__${id}`)).length, group.count);
  }
});
