import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { ParsedArgs } from "../../../../cli/shared/types.ts";
import type { SourceTriggerDiscoveryError } from "veryfront/trigger";
import {
  type QueuedOutputStream,
  setQueuedOutputStreamsForTesting,
} from "../../../../cli/utils/index.ts";
import { setJsonMode } from "#cli/shared/json-output";
import { resetInteractiveMode } from "../../../../cli/shared/interactive.ts";
import { join } from "#veryfront/compat/path/index.ts";
import { withCwd } from "#veryfront/testing/cwd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { parseCliArgs } from "#cli/shared/args";

// Command modules load inside each test, after the test harness has set up
// its environment overlay: some of them load runtime modules that seal Deno.env.
const loadTriggerUtils = () => import("../../../../cli/commands/trigger-utils.ts");

const brokenScheduleError: SourceTriggerDiscoveryError = {
  kind: "source_trigger_discovery_error",
  sourceKind: "schedule",
  sourcePath: "schedules/broken.ts",
  code: "parse_error",
  message: "failed",
};

/**
 * On Node, output written to a pipe is queued, and an immediate exit drops the
 * part the pipe has not taken yet. A command that exits right after printing a
 * result must wait until that output has left the process.
 */

/** A stream that holds each write until the test releases it, as a full pipe does. */
function createHeldStream() {
  const callbacks: Array<(error?: Error | null) => void> = [];
  let markWritten!: () => void;
  const written = new Promise<void>((resolve) => markWritten = resolve);
  const stream: QueuedOutputStream = {
    write: (_chunk, callback) => {
      callbacks.push(callback);
      markWritten();
    },
  };
  return {
    stream,
    written,
    release: () => {
      for (const callback of callbacks.splice(0)) callback();
    },
  };
}

class ExitCalled extends Error {}

function args(...positional: string[]): ParsedArgs {
  return { _: positional } as ParsedArgs;
}

describe("CLI commands exit only after their printed output has left", () => {
  const originalExit = Deno.exit;
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  const originalInfo = console.info;
  let exitCodes: number[];

  beforeEach(() => {
    exitCodes = [];
    Deno.exit = ((code?: number) => {
      exitCodes.push(code ?? 0);
      throw new ExitCalled();
    }) as typeof Deno.exit;
    console.log = () => {};
    console.error = () => {};
    console.warn = () => {};
    console.info = () => {};
  });

  afterEach(() => {
    Deno.exit = originalExit;
    console.log = originalLog;
    console.error = originalError;
    console.warn = originalWarn;
    console.info = originalInfo;
    setQueuedOutputStreamsForTesting();
    setJsonMode(false);
    resetInteractiveMode();
  });

  async function assertExitWaitsForOutput(
    run: () => Promise<unknown>,
    expectedCode: number,
  ): Promise<void> {
    const stdout = createHeldStream();
    const stderr = createHeldStream();
    setQueuedOutputStreamsForTesting([stdout.stream, stderr.stream]);

    const settled = run().then(() => undefined, (error: unknown) => error);
    const first = await Promise.race([
      stdout.written.then(() => "waiting" as const),
      settled.then(() => "settled" as const),
    ]);

    assertEquals(exitCodes, [], "the command exited before its output had left the process");
    assertEquals(first, "waiting");

    stdout.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(exitCodes, [], "the command exited before stderr had written its output");

    stderr.release();
    const outcome = await settled;
    assert(outcome instanceof ExitCalled, `expected an exit, got ${String(outcome)}`);
    assertEquals(exitCodes, [expectedCode]);
  }

  it("trigger list in --json mode with discovery errors", async () => {
    setJsonMode(true);
    await assertExitWaitsForOutput(
      async () =>
        (await loadTriggerUtils()).outputTriggerList({
          command: "schedules",
          items: [],
          errors: [brokenScheduleError],
          formatItem: String,
        }),
      1,
    );
  });

  it("trigger list in text mode with discovery errors", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await loadTriggerUtils()).outputTriggerList({
          command: "schedules",
          items: [],
          errors: [brokenScheduleError],
          formatItem: String,
        }),
      1,
    );
  });

  it("skills validate in --json mode with an invalid skill", async () => {
    await withTempDir(async (dir) => {
      setJsonMode(true);
      await assertExitWaitsForOutput(
        async () =>
          (await import("../../../../cli/commands/skills/validate.ts")).validateSkill(
            args("skills", "validate", dir),
          ),
        1,
      );
    });
  });

  it("skills validate in text mode with an invalid skill", async () => {
    await withTempDir(async (dir) => {
      await assertExitWaitsForOutput(
        async () =>
          (await import("../../../../cli/commands/skills/validate.ts")).validateSkill(
            args("skills", "validate", dir),
          ),
        1,
      );
    });
  });

  it("skills info in --json mode without a name", async () => {
    setJsonMode(true);
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/commands/skills/handler.ts")).handleSkillsCommand(
          args("skills", "info"),
        ),
      2,
    );
  });

  it("skills create without a name", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/commands/skills/create.ts")).createSkill(
          args("skills", "create"),
        ),
      2,
    );
  });

  it("completions for an unknown shell", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/commands/completions/handler.ts")).handleCompletionsCommand(
          args("completions", "tcsh"),
        ),
      2,
    );
  });

  it("extension without a subcommand", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/commands/extension/handler.ts")).handleExtensionCommand(
          args("extension"),
        ),
      2,
    );
  });

  it("skills create with an invalid name", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/commands/skills/create.ts")).createSkill(
          args("skills", "create", "Not_A_Valid_Name"),
        ),
      2,
    );
  });

  it("extension init without a name", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/commands/extension/handler.ts")).handleExtensionCommand(
          args("extension", "init"),
        ),
      2,
    );
  });

  it("extension init with an invalid name", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/commands/extension/handler.ts")).handleExtensionCommand(
          args("extension", "init", "Not_A_Valid_Name"),
        ),
      2,
    );
  });

  it("extension validate with an invalid extension", async () => {
    await withTempDir(async (dir) => {
      await assertExitWaitsForOutput(
        async () =>
          (await import("../../../../cli/commands/extension/validate-command.ts"))
            .runExtensionValidate(dir),
        1,
      );
    });
  });

  it("--version in --json mode", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/router.ts")).routeCommand(
          { version: true, json: true, _: [] } as unknown as ParsedArgs,
        ),
      0,
    );
  });

  it("help", async () => {
    await assertExitWaitsForOutput(
      async () => (await import("../../../../cli/router.ts")).routeCommand(args("help")),
      0,
    );
  });

  it("an unknown command in --json mode", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/router.ts")).routeCommand(
          { _: ["no-such-command"], json: true } as unknown as ParsedArgs,
        ),
      2,
    );
  });

  it("a command that throws in --json mode, through the router's error boundary", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/router.ts")).routeCommand(
          { _: ["schema", "no-such-command"], json: true } as ParsedArgs,
        ),
      2,
    );
  });

  it("a command that throws in text mode, through the router's error boundary", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/router.ts")).routeCommand(
          { _: ["schema", "no-such-command"] } as ParsedArgs,
        ),
      2,
    );
  });

  it("test in --json mode when a test fails", async () => {
    await withTempDir(async (dir) => {
      // An empty project is a successful run. Exercise the failure exit with a real failure.
      await Deno.writeTextFile(
        join(dir, "failure.test.ts"),
        'Deno.test("fixture", () => { throw new Error("fixture failure"); });\n',
      );
      setJsonMode(true);
      await withCwd(dir, () =>
        assertExitWaitsForOutput(
          async () =>
            (await import("../../../../cli/commands/test/handler.ts")).handleTestCommand(
              args("test"),
            ),
          1,
        ));
    });
  });

  it("build in --json mode when the build fails", async () => {
    await withTempDir(async (dir) => {
      await Deno.mkdir(join(dir, "app"));
      await Deno.writeTextFile(join(dir, "app/page.mdx"), "# Home\n");
      setJsonMode(true);
      await withCwd(dir, () =>
        assertExitWaitsForOutput(
          async () =>
            (await import("../../../../cli/commands/build/handler.ts")).handleBuildCommand(
              parseCliArgs(["build", "--json", "--output", dir]),
            ),
          1,
        ));
    });
  });

  it("build --preset embedded in --json mode when the build fails", async () => {
    await withTempDir(async (dir) => {
      await Deno.mkdir(join(dir, "app"));
      await Deno.writeTextFile(join(dir, "app/page.mdx"), "# Home\n");
      await Deno.writeTextFile(join(dir, "not-a-directory"), "");
      setJsonMode(true);
      await withCwd(dir, () =>
        assertExitWaitsForOutput(
          async () =>
            (await import("../../../../cli/commands/build/handler.ts")).handleBuildCommand(
              parseCliArgs([
                "build",
                "--preset",
                "embedded",
                "--json",
                "--output",
                join(dir, "not-a-directory"),
              ]),
            ),
          1,
        ));
    });
  });

  it("analyze-chunks when the manifest cannot be written", async () => {
    await withTempDir(async (dir) => {
      await assertExitWaitsForOutput(
        async () =>
          (await import("../../../../cli/commands/analyze-chunks/command.ts")).analyzeChunksCommand(
            {
              projectDir: dir,
              output: join(dir, "missing", "manifest.json"),
            },
          ),
        1,
      );
    });
  });

  it("docs on the early path that runs before CLI startup", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/commands/docs/command.ts")).runDocsCommandAndExit([
          "--json",
        ]),
      0,
    );
  });

  it("the internal scaffold writer, whose parent parses its stdout as JSON", async () => {
    await assertExitWaitsForOutput(
      async () =>
        (await import("../../../../cli/scaffold/secure-writer.ts")).exitSecureScaffoldWriterProcess(
          () => Promise.reject(new TypeError("unsafe-directory")),
        ),
      0,
    );
  });

  // The two cases above call the exit wrappers directly. These entry points
  // must keep calling them rather than exiting on their own.
  for (
    const entryPoint of [
      "../../../../cli/main.ts",
      "../../../../cli/scaffold/secure-writer.ts",
      "../../../../cli/commands/docs/command.ts",
    ]
  ) {
    it(`${entryPoint.replace(/^(\.\.\/)+/, "")} never exits without waiting for output`, async () => {
      const source = await Deno.readTextFile(new URL(entryPoint, import.meta.url));
      const immediateExits = source.split("\n").filter((line) =>
        /\b(?:Deno|process)\.exit\s*\(/.test(line)
      );
      assertEquals(immediateExits, []);
    });
  }
});
