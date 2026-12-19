import {
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { VeryfrontError } from "#veryfront/errors";
import { normalizeEagerLoadingConfig } from "./eager-loading-config.ts";

describe("normalizeEagerLoadingConfig", () => {
  it("returns a config without eager fields unchanged", () => {
    const config = { bootstrapSkill: "plan", bootstrapTools: ["read"] };
    assertStrictEquals(normalizeEagerLoadingConfig(config), config);
  });

  it("resolves the eager fields to the startup fields and removes them", () => {
    const config = {
      id: "planner",
      eagerSkills: ["plan"],
      eagerTools: ["read"],
      optionalEagerTools: ["write"],
    };
    assertEquals(
      normalizeEagerLoadingConfig(config),
      {
        id: "planner",
        bootstrapSkill: "plan",
        bootstrapTools: ["read"],
        optionalBootstrapTools: ["write"],
      } as unknown as typeof config,
    );
    assertEquals(config.eagerSkills, ["plan"]);
  });

  it("treats an empty eagerSkills list as no startup skill", () => {
    const normalized = normalizeEagerLoadingConfig({ eagerSkills: [] as string[] });
    assertEquals(Object.hasOwn(normalized, "bootstrapSkill"), false);
    assertEquals(Object.hasOwn(normalized, "eagerSkills"), false);
  });

  it("keeps a null prototype", () => {
    const config = Object.assign(Object.create(null), { eagerTools: ["read"] });
    const normalized = normalizeEagerLoadingConfig(config);
    assertEquals(Object.getPrototypeOf(normalized), null);
    assertEquals(normalized.bootstrapTools, ["read"]);
  });

  it("accepts a field and its deprecated alias when they agree", () => {
    assertEquals(
      normalizeEagerLoadingConfig({
        eagerSkills: ["plan"],
        bootstrapSkill: "plan",
        eagerTools: ["read"],
        bootstrapTools: ["read"],
      }),
      { bootstrapSkill: "plan", bootstrapTools: ["read"] } as never,
    );
  });

  for (
    const [name, config, detail] of [
      ["more than one eager skill", { eagerSkills: ["plan", "cite"] }, "at most one skill ID"],
      ["a non-array eagerSkills", { eagerSkills: "plan" }, "must be an array of skill IDs"],
      ["an empty eager skill ID", { eagerSkills: [""] }, "must be an array of skill IDs"],
      ["a non-string eager skill", { eagerSkills: [1] }, "must be an array of skill IDs"],
      ["a non-array eagerTools", { eagerTools: "read" }, "eagerTools must be an array"],
      [
        "a non-array optionalEagerTools",
        { optionalEagerTools: "read" },
        "optionalEagerTools must be an array",
      ],
      [
        "eagerSkills that disagrees with bootstrapSkill",
        { eagerSkills: ["plan"], bootstrapSkill: "cite" },
        "only one of eagerSkills or the deprecated bootstrapSkill",
      ],
      [
        "an empty eagerSkills beside bootstrapSkill",
        { eagerSkills: [], bootstrapSkill: "cite" },
        "only one of eagerSkills or the deprecated bootstrapSkill",
      ],
      [
        "eagerTools that disagrees with bootstrapTools",
        { eagerTools: ["read"], bootstrapTools: ["write"] },
        "only one of eagerTools or the deprecated bootstrapTools",
      ],
      [
        "optionalEagerTools that disagrees with optionalBootstrapTools",
        { optionalEagerTools: ["read"], optionalBootstrapTools: ["read", "write"] },
        "only one of optionalEagerTools or the deprecated optionalBootstrapTools",
      ],
    ] as const
  ) {
    it(`rejects ${name}`, () => {
      const error = assertThrows(() => normalizeEagerLoadingConfig(config), VeryfrontError);
      assertStringIncludes(String((error as VeryfrontError).detail), detail);
    });
  }
});
