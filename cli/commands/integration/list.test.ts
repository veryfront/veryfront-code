import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseCliArgs } from "#cli/shared/args";
import { INTEGRATION_SUBCOMMANDS, parseIntegrationArgs } from "./command.ts";
import { handleIntegrationCommand } from "./handler.ts";

describe("integration list category filter", () => {
  it("accepts a category matching a command name before the command", () => {
    const args = parseCliArgs(["--category", "deploy", "integration", "list"]);
    assertEquals(args._, ["integration", "list"]);
    assertEquals(args.category, "deploy");
  });

  it("rejects missing and malformed category names", () => {
    for (const value of ["", "Communication", "dev_tools", "a,b", "two words"]) {
      assertEquals(
        parseIntegrationArgs(parseCliArgs(["integration", "list", "--category", value])).success,
        false,
      );
    }
    assertEquals(
      parseIntegrationArgs(parseCliArgs(["integration", "list", "--category"])).success,
      false,
    );
  });

  for (const operation of INTEGRATION_SUBCOMMANDS) {
    if (operation === "list") continue;
    it(`rejects --category on integration ${operation} before project lookup`, async () => {
      const target = operation === "call" ? "github__read" : "github";
      const args = parseCliArgs(["integration", operation, target, "--category", "communication"]);
      await assertRejects(
        () =>
          handleIntegrationCommand(args, {
            resolveConfig: () => {
              throw new Error("unexpected project lookup");
            },
          }),
        Error,
        "--category is not supported by this integration operation",
      );
    });
  }
});
