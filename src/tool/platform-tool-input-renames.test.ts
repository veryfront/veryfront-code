import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  listedPlatformToolInput,
  RENAMED_PLATFORM_TOOL_INPUTS,
} from "./platform-tool-input-renames.ts";

describe("listedPlatformToolInput", () => {
  it("renames every listed input under both spellings of its tool", () => {
    for (const [tool, previous, current] of RENAMED_PLATFORM_TOOL_INPUTS) {
      for (const name of [tool, `veryfront__${tool}`]) {
        assertEquals(
          listedPlatformToolInput(name, { [previous]: "value", other: 1 }),
          { other: 1, [current]: "value" },
          `${name} ${previous}`,
        );
      }
    }
  });

  it("renames the inputs of a tool called by its previous name", () => {
    assertEquals(
      listedPlatformToolInput("veryfront__list_project_logs", { search: "timeout" }),
      { query: "timeout" },
    );
  });

  it("reads null under a previous name as omitted", () => {
    assertEquals(listedPlatformToolInput("get_file", { branch_id: null, file_path: "a.ts" }), {
      file_path: "a.ts",
    });
  });

  it("sends the names an older platform lists when it lists only the previous ones", () => {
    const older = { type: "object", properties: { path: {}, branch_id: {}, content: {} } };
    const sent = { path: "a.ts", branch_id: "b", content: "x" };
    for (const input of [sent, { file_path: "a.ts", branch: "b", content: "x" }]) {
      assertEquals(listedPlatformToolInput("update_file", input, older), sent);
    }
  });

  it("leaves a call that sends both names for the platform to check", () => {
    const input = { path: "a.ts", file_path: "b.ts" };
    assertEquals(listedPlatformToolInput("get_file", input), input);
  });

  it("leaves other tools and inputs that kept their name", () => {
    assertEquals(listedPlatformToolInput("create_file", { path: "a.ts" }), { path: "a.ts" });
    assertEquals(listedPlatformToolInput("merge_branch", { branch_id: "b" }), { branch_id: "b" });
    assertEquals(listedPlatformToolInput("github__get_file", { path: "a.ts" }), { path: "a.ts" });
    assertEquals(listedPlatformToolInput("constructor", { path: "a.ts" }), { path: "a.ts" });
  });
});
