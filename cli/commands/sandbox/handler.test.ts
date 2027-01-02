import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseArgsOrThrow, parseCliArgs } from "#cli/shared/args";
import { COMMANDS } from "../../help/command-definitions.ts";

import { parseSandboxArgs, runRemoteCommand } from "./command.ts";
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
  it("passes the requested timeout and otherwise leaves the API default alone", async () => {
    for (const seconds of [45, 600, undefined]) {
      const flags = seconds === undefined ? [] : ["--timeout", String(seconds)];
      const args = parseCliArgs(["sandbox", "run", ...flags, "--", "pnpm", "test"]);
      const { timeout } = parseArgsOrThrow(parseSandboxArgs, "sandbox", args);
      const code = await runRemoteCommand(
        {
          async *streamCommand(command, options) {
            assertEquals(command, "cd 'repo' && exec -- 'pnpm' 'test'");
            assertEquals(options, seconds === undefined ? undefined : { timeoutSeconds: seconds });
            yield { type: "exit", exitCode: 0 };
          },
        },
        { root: "/project", cwd: "/project", remote: "repo" },
        args._.slice(3).map(String),
        () => {},
        timeout,
      );
      assertEquals(code, 0);
    }
  });

  it("rejects invalid timeouts as usage errors before syncing the checkout", async () => {
    for (const value of ["0", "-5", "abc", "1.5"]) {
      const args = parseCliArgs(["sandbox", "run", "--timeout", value, "--", "pnpm", "test"]);
      await assertRejects(() => handleSandboxCommand(args), Error, "Invalid sandbox arguments");
    }
  });

  it("explains how nested .gitignore rules affect uploads", () => {
    assertEquals(COMMANDS.sandbox?.notes?.some((note) => note.includes("nested .gitignore")), true);
  });

  it("documents the separator and preserves all remote arguments after it", () => {
    assertEquals(
      COMMANDS.sandbox?.usage,
      "veryfront sandbox run [--sandbox <id>] [--timeout <seconds>] -- <command...>",
    );
    assertEquals(
      COMMANDS.sandbox?.examples?.includes("veryfront sandbox run --timeout 45 -- pnpm test"),
      true,
    );
    const command = ["sh", "-c", "cat changed.txt; exit 3", "", "--json", "--"];
    const args = parseCliArgs(["sandbox", "run", "--sandbox", "target", "--", ...command]);
    assertEquals(args._, ["sandbox", "run", "--", ...command]);
    assertEquals(args.json, undefined);
    assertEquals(args.sandbox, "target");
  });
});
