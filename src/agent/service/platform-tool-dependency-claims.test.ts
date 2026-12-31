import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { readPlatformToolDependencies } from "./platform-tool-dependency-claims.ts";

describe("agent/service/platform-tool-dependency-claims", () => {
  it("returns a frozen copy of valid wrapper grants", () => {
    const names = ["github__list_issues", "github__create_issue"];
    const input = [{ toolId: "triage", platformTools: names }, {
      toolId: "noop",
      platformTools: [],
    }];
    const result = readPlatformToolDependencies(input);

    assertEquals(result, [
      { toolId: "triage", platformTools: ["github__list_issues", "github__create_issue"] },
      { toolId: "noop", platformTools: [] },
    ]);
    assertEquals(Object.isFrozen(result), true);
    assertEquals(Object.isFrozen(result[0]), true);
    assertEquals(Object.isFrozen(result[0]!.platformTools), true);

    names.push("github__delete_repo");
    assertEquals(result[0]!.platformTools.length, 2);
  });

  it("allows one operation to be granted to several wrappers", () => {
    const result = readPlatformToolDependencies([
      { toolId: "a", platformTools: ["slack__post_message"] },
      { toolId: "b", platformTools: ["slack__post_message"] },
    ]);
    assertEquals(result.length, 2);
  });

  for (
    const [label, value] of [
      ["a non-array", { toolId: "a", platformTools: [] }],
      [
        "more than 100 wrappers",
        Array.from({ length: 101 }, (_, i) => ({
          toolId: `t${i}`,
          platformTools: [],
        })),
      ],
      ["an empty tool id", [{ toolId: "", platformTools: [] }]],
      ["a non-string tool id", [{ toolId: 7, platformTools: [] }]],
      ["a tool id over 128 characters", [{ toolId: "x".repeat(129), platformTools: [] }]],
      ["a duplicate tool id", [{ toolId: "a", platformTools: [] }, {
        toolId: "a",
        platformTools: [],
      }]],
      ["non-array platform tools", [{ toolId: "a", platformTools: "github__list" }]],
    ] as const
  ) {
    it(`refuses ${label}`, () => {
      assertThrows(() => readPlatformToolDependencies(value), Error, "Invalid wrapper grant");
    });
  }

  for (
    const name of [
      "github",
      "github_list",
      "Github__list",
      "github__List",
      "1github__list",
      "github__list-issues",
      `github__${"a".repeat(121)}`,
      42,
    ]
  ) {
    it(`refuses the platform operation ${JSON.stringify(name).slice(0, 40)}`, () => {
      assertThrows(
        () => readPlatformToolDependencies([{ toolId: "a", platformTools: [name] }]),
        Error,
        "Invalid platform operation",
      );
    });
  }

  it("refuses a duplicate operation inside one wrapper", () => {
    assertThrows(
      () =>
        readPlatformToolDependencies([
          { toolId: "a", platformTools: ["github__list", "github__list"] },
        ]),
      Error,
      "Invalid platform operation",
    );
  });

  it("refuses more than 100 grant edges across wrappers", () => {
    const tools = (prefix: string) => Array.from({ length: 51 }, (_, i) => `${prefix}__op_${i}`);
    assertThrows(
      () =>
        readPlatformToolDependencies([
          { toolId: "a", platformTools: tools("github") },
          { toolId: "b", platformTools: tools("slack") },
        ]),
      Error,
      "Platform grant limit exceeded",
    );
  });

  it("refuses accessor properties instead of invoking them", () => {
    let invoked = false;
    const entry = {
      toolId: "a",
      get platformTools() {
        invoked = true;
        return [];
      },
    };
    assertThrows(() => readPlatformToolDependencies([entry]), TypeError, "data property");
    assertEquals(invoked, false);
  });
});
