import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  appToolGroups,
  compactPlatformQuery,
  expandPlatformQuery,
  isPlatformResourceGroup,
  parseAppGroup,
  parsePlatformRange,
  platformToolRanges,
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

it("keeps local names, case and platform names distinct at range boundaries", () => {
  const discovery = { version: 1, type: "platform", domain: "projects", resource: "Files" };
  const names = [
    ...Array.from({ length: 8 }, (_, i) => `A${i}`),
    "Read",
    "read",
    "veryfront__read",
  ];
  const ranges = platformToolRanges("veryfront__projects__files__", names);
  assertEquals(ranges.map((r) => r.count), [9, 2]);
  for (const range of ranges) {
    const matches = parsePlatformRange(range.prefix)!;
    assertEquals(names.filter((name) => matches({ name, discovery })).length, range.count);
    assertEquals(matches({ name: "outlook__read", discovery }), false);
  }
  assertEquals(parsePlatformRange("other__projects__files__#Read..read"), undefined);
  assertEquals(platformToolRanges("veryfront__projects__files__", [...names, "not a tool"]), []);
  assertEquals(
    platformToolRanges("veryfront__projects__files__", names.map((n) => n.repeat(128))),
    [],
  );
});

it("round-trips compact platform ranges and keeps local endpoints unqualified", () => {
  const full = "veryfront__identity-access__api_keys__";
  for (
    const [suffix, expected] of [
      ["", "@identity-access/api_keys"],
      ["#veryfront__Read..veryfront__read", "@identity-access/api_keys#Read..read"],
      ["#read..veryfront__read", full + "#read..veryfront__read"],
      ["#Read..read", full + "#Read..read"],
    ] as const
  ) {
    const compact = compactPlatformQuery(full + suffix);
    assertEquals(compact, expected);
    assertEquals(expandPlatformQuery(compact), full + suffix);
  }
  for (const literal of ["identity-access/api_keys", "@agents/tools#one", "outlook__#mail"]) {
    assertEquals(expandPlatformQuery(literal), literal);
  }
});
