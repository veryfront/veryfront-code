import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseCliArgs } from "#cli/shared/args";
import { COMMANDS } from "../../help/command-definitions.ts";

import { handleSandboxCommand } from "./handler.ts";

describe("sandbox run", () => {
  it("requires a command after -- and a valid sandbox ID when specified", async () => {
    for (
      const flags of [["--"], ["echo"], ["--sandbox", "--", "echo"], [
        "--sandbox",
        "..",
        "--",
        "echo",
      ]]
    ) {
      await assertRejects(
        () => handleSandboxCommand(parseCliArgs(["sandbox", "run", ...flags])),
        Error,
        "sandbox",
      );
    }
  });
  it("documents the separator and preserves all remote arguments after it", () => {
    assertEquals(COMMANDS.sandbox?.usage, "veryfront sandbox run [--sandbox <id>] -- <command...>");
    const command = ["sh", "-c", "cat changed.txt; exit 3", "", "--json", "--"];
    const args = parseCliArgs(["sandbox", "run", "--sandbox", "target", "--", ...command]);
    assertEquals(args._, ["sandbox", "run", "--", ...command]);
    assertEquals(args.json, undefined);
    assertEquals(args.sandbox, "target");
  });
});
