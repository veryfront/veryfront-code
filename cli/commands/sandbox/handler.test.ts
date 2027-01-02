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

describe("sandbox ssh", () => {
  it("names the expected form for malformed local forwards before selecting a sandbox", async () => {
    for (
      const flags of [
        ["-L"],
        ["-L", ""],
        ["-L", "3000"],
        ["-L", "3000:localhost:3000"],
        ["-L", "0:80"],
        ["-L", "80:0"],
        ["-L", "65536:1"],
        ["-L", "1:65536"],
        ["-L", "-1:3000"],
        ["-L", "80:1e2"],
        ["-L", "80:8080 "],
        ["-L", "bad", "-L", "80:8080"],
        ["-L", "80:8080", "-L"],
      ]
    ) {
      const args = parseCliArgs(["sandbox", "ssh", ...flags]);
      await assertRejects(() => handleSandboxCommand(args), Error, "-L <local>:<remote>");
    }
  });

  it("expands a single local and remote port pair for OpenSSH", async () => {
    const sessions: string[][] = [];
    await handleSandboxCommand(
      parseCliArgs(["sandbox", "ssh", "-L", "3000:3000"]),
      (_, options) => {
        sessions.push(options);
        return Promise.resolve();
      },
    );
    assertEquals(sessions, [[
      "-o",
      "ExitOnForwardFailure=yes",
      "-L",
      "127.0.0.1:3000:127.0.0.1:3000",
    ]]);
  });

  it("rejects run options, extra arguments, and arbitrary SSH options", async () => {
    for (
      const flags of [["--timeout", "45"], ["--", "echo"], ["-R", "8080:80"], ["--sandbox", ".."]]
    ) {
      const args = parseCliArgs(["sandbox", "ssh", "-L", "3000:80", ...flags]);
      await assertRejects(() => handleSandboxCommand(args), Error, "sandbox ssh");
    }
  });

  it("passes loopback forwards to one SSH session, keeping local and remote ports distinct", async () => {
    const id = "b9cbb80c-e3b7-4e15-95ae-27cc409137d7";
    const args = parseCliArgs([
      "sandbox",
      "ssh",
      "--sandbox",
      id,
      "-L",
      "3000:8080",
      "-L",
      "65535:1",
    ]);
    const sessions: unknown[] = [];
    await handleSandboxCommand(args, (sandbox, options) => {
      sessions.push({ sandbox, options });
      return Promise.resolve();
    });
    assertEquals(sessions, [{
      sandbox: id,
      options: [
        "-o",
        "ExitOnForwardFailure=yes",
        "-L",
        "127.0.0.1:3000:127.0.0.1:8080",
        "-L",
        "127.0.0.1:65535:127.0.0.1:1",
      ],
    }]);
  });

  it("leaves a plain SSH session unchanged", async () => {
    const sessions: string[][] = [];
    await handleSandboxCommand(parseCliArgs(["sandbox", "ssh"]), (_, options) => {
      sessions.push(options);
      return Promise.resolve();
    });
    assertEquals(sessions, [[]]);
  });

  it("keeps local forwarding separate from sandbox run flags and remote arguments", async () => {
    const args = parseCliArgs(["sandbox", "run", "-L", "3000:80", "--", "echo"]);
    await assertRejects(() => handleSandboxCommand(args), Error, "Unknown option -L");
    const remote = parseCliArgs(["sandbox", "run", "--", "curl", "-L", "example.test"]);
    assertEquals(remote._, ["sandbox", "run", "--", "curl", "-L", "example.test"]);
  });
});
