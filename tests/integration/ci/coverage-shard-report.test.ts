import { join } from "#std/path";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { runShardBatches, writeShardReport } from "../../../scripts/test/coverage-ci.ts";

describe("coverage shard report", () => {
  for (
    const [kind, contents] of [
      ["empty", ""],
      ["truncated", '{"scriptId":"1","functions":[{'],
    ] as const
  ) {
    it(`keeps ${kind} profiles for diagnosis and publishes no partial LCOV`, async () => {
      await withTempDir(async (dir) => {
        const profile = `${dir}/broken.json`;
        const other = `${dir}/other.json`;
        const valid = JSON.stringify({
          scriptId: "2",
          url: import.meta.url,
          functions: [],
        });
        await Deno.writeTextFile(other, valid);
        await Deno.writeTextFile(profile, contents);
        await assertRejects(
          () => writeShardReport(dir),
          Error,
          "deno coverage",
        );
        assertEquals(await Deno.readTextFile(other), valid);
        assertEquals(await Deno.readTextFile(profile), contents);
        await assertRejects(
          () => Deno.stat(`${dir}/lcov.info`),
          Deno.errors.NotFound,
        );
      });
    });
  }
});

describe("coverage shard collection", () => {
  const batches = [["a.test.ts"], ["b.test.ts"]];

  it("repeats every batch once and reports only the fresh collection", async () => {
    await withTempDir(async (root) => {
      const dir = `${root}/shard`;
      const runs: string[] = [];
      const reports: string[][] = [];
      await runShardBatches(dir, batches, async (args) => {
        assert(args.includes(`--coverage=${dir}`));
        runs.push(args.at(-1)!);
        await Deno.mkdir(dir, { recursive: true });
        await Deno.writeTextFile(`${dir}/${runs.length}.json`, runs.length === 1 ? "" : "{}");
      }, async (path) => {
        reports.push((await Array.fromAsync(Deno.readDir(path))).map((f) => f.name).sort());
      });
      assertEquals(runs, ["a.test.ts", "b.test.ts", "a.test.ts", "b.test.ts"]);
      assertEquals(reports, [["3.json", "4.json"]]);
      const saved = (await Array.fromAsync(Deno.readDir(root))).filter((f) => f.name !== "shard");
      assertEquals(saved.length, 1);
      const original = `${root}/${saved[0]!.name}`;
      assertEquals(await Deno.readTextFile(`${original}/1.json`), "");
      assertEquals(await Deno.readTextFile(`${original}/2.json`), "{}");
    });
  });

  it("fails on a second truncated collection and names every broken profile", async () => {
    await withTempDir(async (root) => {
      const dir = `${root}/shard`;
      let runs = 0;
      const error = await assertRejects(
        () =>
          runShardBatches(dir, batches, async () => {
            await Deno.mkdir(dir, { recursive: true });
            await Deno.writeTextFile(`${dir}/${++runs}.json`, '{"scriptId":');
          }),
        Error,
        "3.json",
      );
      assert(error instanceof Error);
      assertStringIncludes(error.message, "4.json");
      assertEquals(runs, 4);
      assertEquals(await Deno.readTextFile(`${dir}/3.json`), '{"scriptId":');
      await assertRejects(() => Deno.stat(`${dir}/lcov.info`), Deno.errors.NotFound);
    });
  });

  it("propagates a failed batch even if it left an empty profile", async () => {
    await withTempDir(async (dir) => {
      let runs = 0;
      await assertRejects(
        () =>
          runShardBatches(dir, batches, async () => {
            runs++;
            await Deno.writeTextFile(`${dir}/broken.json`, "");
            throw new Error("test failed");
          }),
        Error,
        "test failed",
      );
      assertEquals(runs, 1);
    });
  });

  it("does not recollect valid JSON rejected by deno coverage", async () => {
    await withTempDir(async (dir) => {
      let runs = 0;
      await assertRejects(
        () =>
          runShardBatches(dir, batches, async () => {
            await Deno.writeTextFile(`${dir}/${++runs}.json`, "{}");
          }),
        Error,
        "deno coverage",
      );
      assertEquals(runs, 2);
    });
  });
});

describe("coverage shard stall diagnostics", () => {
  it("names a stuck file after partial results while excluding files that finished", async () => {
    const fixture = await Deno.makeTempDir();
    const passed = join(fixture, "a-passed.test.ts");
    const empty = join(fixture, "b-empty.test.ts");
    const stalled = join(fixture, "z-stalled.test.ts");
    const ready = join(fixture, "stalled.ready");
    await Deno.writeTextFile(passed, 'Deno.test("passes", () => {});');
    await Deno.writeTextFile(empty, "export {};");
    await Deno.writeTextFile(
      stalled,
      `
      Deno.test("passes first", () => {});
      Deno.test("stalls", async () => {
        Deno.writeTextFileSync(new URL("./stalled.ready", import.meta.url), "");
        await new Promise<void>(() => setInterval(() => {}, 1_000));
      });
    `,
    );
    let child: Deno.ChildProcess | undefined;
    let diagnostic: string | undefined;
    let lastDiagnostic: string | undefined;
    let childStderr = "";
    let progressDir: string | undefined;
    let runs = 0;
    try {
      await assertRejects(
        () =>
          runShardBatches(
            join(fixture, "coverage"),
            [[passed, empty, stalled]],
            async (args, env) => {
              runs++;
              progressDir = env?.VERYFRONT_COVERAGE_PROGRESS_DIR;
              assert(progressDir, "Expected a per-batch progress directory");
              const preload = args.find((arg) =>
                arg === "--preload=scripts/test/coverage-progress-preload.ts"
              );
              assert(preload, "Expected the coverage progress preload");
              child = new Deno.Command(Deno.execPath(), {
                args: [
                  "test",
                  "--no-config",
                  "--no-check",
                  "--parallel",
                  `--allow-write=${fixture},${progressDir}`,
                  "--allow-env=VERYFRONT_COVERAGE_PROGRESS_DIR",
                  preload,
                  passed,
                  empty,
                  stalled,
                ],
                env,
                stdout: "piped",
                stderr: "piped",
              }).spawn();
              const deadline = setTimeout(() => child?.kill("SIGTERM"), 10_000);
              try {
                const result = await child.output();
                childStderr = new TextDecoder().decode(result.stderr);
                assertEquals(result.success, false);
                assertStringIncludes(
                  new TextDecoder().decode(result.stdout),
                  "passes first",
                );
                throw new Error("fixture terminated");
              } finally {
                clearTimeout(deadline);
                child = undefined;
              }
            },
            () =>
              Promise.reject(
                new Error("Must not report coverage after a failed child"),
              ),
            {
              intervalMs: 25,
              warn: (message: string) => {
                lastDiagnostic = message;
                if (
                  !child || diagnostic || !message.includes(stalled) ||
                  message.includes(passed) || message.includes(empty)
                ) return;
                try {
                  Deno.statSync(ready);
                } catch (error) {
                  if (error instanceof Deno.errors.NotFound) return;
                  throw error;
                }
                diagnostic = message;
                child.kill("SIGTERM");
              },
            },
          ),
        Error,
        "fixture terminated",
      );
      assert(
        diagnostic,
        `Expected just the stalled file before child exit. Last diagnostic: ${lastDiagnostic}; stderr: ${childStderr}`,
      );
      assertEquals(runs, 1);
      assert(progressDir);
      await assertRejects(() => Deno.stat(progressDir!), Deno.errors.NotFound);
    } finally {
      await Deno.remove(fixture, { recursive: true });
    }
  });
});
