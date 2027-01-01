import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  declaresBunWorkspaceMembers,
  isBunWorkspaceMemberDirectory,
} from "./loader-bun-workspace.ts";

describe("Bun workspace membership", () => {
  it("recognizes array declarations and own packages arrays without reading getters", () => {
    const accessor = {
      get packages(): string[] {
        throw new Error("Unexpected packages read");
      },
    };
    assertEquals(declaresBunWorkspaceMembers([]), true);
    assertEquals(declaresBunWorkspaceMembers({ packages: [] }), true);
    assertEquals(declaresBunWorkspaceMembers(accessor), false);
    assertEquals(isBunWorkspaceMemberDirectory("/repo", "/repo/app", accessor), false);
  });

  it("includes descendants of a matching member and excludes unrelated paths", () => {
    const members = { packages: ["{apps,tools}/**/web-[a-c]"] };
    assertEquals(isBunWorkspaceMemberDirectory("/repo", "/repo/apps/ui/web-b/src", members), true);
    assertEquals(isBunWorkspaceMemberDirectory("/repo", "/repo/tools/web-z", members), false);
    assertEquals(isBunWorkspaceMemberDirectory("/repo", "/other/apps/web-b", members), false);
  });
});
