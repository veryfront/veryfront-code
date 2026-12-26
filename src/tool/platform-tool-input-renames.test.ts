import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  currentPlatformToolInput,
  RENAMED_PLATFORM_TOOL_INPUTS,
} from "./platform-tool-input-renames.ts";

describe("currentPlatformToolInput", () => {
  it("renames every listed input under both spellings of its tool", () => {
    for (const [tool, previous, current] of RENAMED_PLATFORM_TOOL_INPUTS) {
      for (const name of [tool, `veryfront__${tool}`]) {
        assertEquals(
          currentPlatformToolInput(name, { [previous]: "value", other: 1 }),
          { other: 1, [current]: "value" },
          `${name} ${previous}`,
        );
      }
    }
  });

  it("renames the inputs of a tool called by its previous name", () => {
    assertEquals(
      currentPlatformToolInput("veryfront__list_project_logs", { search: "timeout" }),
      { query: "timeout" },
    );
  });

  it("reads null under a previous name as omitted", () => {
    assertEquals(currentPlatformToolInput("get_file", { branch_id: null, file_path: "a.ts" }), {
      file_path: "a.ts",
    });
  });

  it("leaves a call that sends both names for the platform to check", () => {
    const input = { path: "a.ts", file_path: "b.ts" };
    assertEquals(currentPlatformToolInput("get_file", input), input);
  });

  it("leaves other tools and inputs that kept their name", () => {
    assertEquals(currentPlatformToolInput("create_file", { path: "a.ts" }), { path: "a.ts" });
    assertEquals(currentPlatformToolInput("merge_branch", { branch_id: "b" }), { branch_id: "b" });
    assertEquals(currentPlatformToolInput("github__get_file", { path: "a.ts" }), { path: "a.ts" });
    assertEquals(currentPlatformToolInput("constructor", { path: "a.ts" }), { path: "a.ts" });
  });
});
