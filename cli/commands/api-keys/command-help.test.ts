import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { COMMANDS, getStructuredMainHelp } from "../../help/index.ts";

describe("api-keys help", () => {
  it("shows the read-only list command and JSON example in default help", () => {
    const help = getStructuredMainHelp().commands.find((command) => command.name === "api-keys");
    assertEquals(COMMANDS["api-keys"]?.subcommands, ["list"]);
    assertEquals(help?.usage, "veryfront api-keys list [--json]");
    assertEquals(help?.examples.includes("veryfront api-keys list --json"), true);
  });
});
