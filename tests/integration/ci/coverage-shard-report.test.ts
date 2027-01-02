import { join, toFileUrl } from "#std/path";
import { runPermissionlessWorker } from "../../_helpers/permissionless-worker.ts";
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

  it("collects both idle route analysis workers before the test process exits", async () => {
    await withTempDir(async (root) => {
      const fixture = join(root, "idle.test.ts");
      const pool = new URL(
        "../../../src/routing/api/module-loader/source-analysis-pool.ts",
        import.meta.url,
      );
      const entry = new URL("./source-analysis-worker-entry.ts", pool);
      // Small requests leave the shared pool warm. The last test file has no
      // later work to keep the process alive while its native workers exit.
      await Deno.writeTextFile(
        fixture,
        `
        import { getProjectBuildLimiter } from ${JSON.stringify(pool.href)};
        Deno.test("idle pool", async () => {
          await Promise.all(["a", "b"].map((key) =>
            getProjectBuildLimiter().run(key, async ({ analyze }) => {
              const result = await analyze.locateImportMeta("export const here = import.meta.url");
              if (result?.sites.length !== 1) throw new Error("Missing import.meta site");
            })
          ));
        });
        `,
      );
      let entries = 0;
      await runShardBatches(join(root, "coverage"), [[fixture]], undefined, async (dir) => {
        for await (const file of Deno.readDir(dir)) {
          const profile = JSON.parse(await Deno.readTextFile(join(dir, file.name)));
          if (profile.url === entry.href) entries++;
        }
      });
      assertEquals(entries, 2);
    });
  });

  it("collects the permissionless evaluator worker before process exit", async () => {
    await withTempDir(async (root) => {
      const fixture = join(root, "permissionless.test.ts");
      const helper = new URL("../../_helpers/permissionless-worker.ts", import.meta.url);
      const evaluator = new URL("../../../src/config/declarative-evaluator.ts", import.meta.url);
      const parser = new URL(
        "../../../extensions/ext-parser-babel/src/parser-only.ts",
        import.meta.url,
      );
      // Keep native profile serialization active beyond the host's own flush.
      const graph = join(root, "worker-graph.ts");
      await Deno.writeTextFile(
        graph,
        Array.from({ length: 100_000 }, (_, i) => `export function value${i}() { return ${i}; }`)
          .join("\n"),
      );
      const source = `
        import * as graph from ${JSON.stringify(toFileUrl(graph).href)};
        globalThis.graph = graph;
        import { evaluateDeclarativeConfigWithParser } from ${JSON.stringify(evaluator.href)};
        import { BabelParseOnlyParser } from ${JSON.stringify(parser.href)};
        const result = await evaluateDeclarativeConfigWithParser({
          source: 'export default {title: "coverage"}',
          environmentName: "test", environment: {},
        }, new BabelParseOnlyParser());
        globalThis.postMessage(result.title);
      `;
      await Deno.writeTextFile(
        fixture,
        `
        import { runPermissionlessWorker } from ${JSON.stringify(helper.href)};
        Deno.test("permissionless evaluator", async () => {
          // Loading the graph and serializing its profile are separate expensive steps.
          const result = await runPermissionlessWorker(${JSON.stringify(source)}, "evaluator", {
            separateCoverageDeadline: true,
          });
          if (result !== "coverage") throw new Error("Missing worker result");
        });
      `,
      );
      const entries: string[] = [];
      await runShardBatches(join(root, "coverage"), [[fixture]], undefined, async (dir) => {
        for await (const file of Deno.readDir(dir)) {
          const profile = JSON.parse(await Deno.readTextFile(join(dir, file.name)));
          entries.push(profile.url);
        }
      });
      assertEquals(entries.filter((url) => url === evaluator.href).length, 1);
      assertEquals(entries.filter((url) => url.startsWith("blob:")).length, 1);
    });
  });

  for (
    const [phase, source] of [
      ["evaluation", 'throw new Error("fixture failure")'],
      ["module loading", 'import "data:text/javascript,invalid%20syntax!";'],
    ] as const
  ) {
    it(`drains permissionless worker resources after ${phase} fails`, async () => {
      await assertRejects(
        () => runPermissionlessWorker(source),
        Error,
        "Permissionless evaluator Worker failed",
      );
    });
  }

  it("preserves the timeout when a permissionless worker never yields", async () => {
    // terminate() can't interrupt a synchronous loop. Keep it out of the
    // test process and stop the child as soon as the helper rejects.
    const helper = new URL("../../_helpers/permissionless-worker.ts", import.meta.url);
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        "eval",
        "--unstable-worker-options",
        `
        import { runPermissionlessWorker } from ${JSON.stringify(helper.href)};
        try {
          await runPermissionlessWorker("while (true) {}");
        } catch (error) {
          console.log(error.message);
          Deno.exit(0);
        }
        throw new Error("Expected the worker to time out");
        `,
      ],
      signal: AbortSignal.timeout(10_000),
    }).output();
    assert(output.success, new TextDecoder().decode(output.stderr));
    assertEquals(
      new TextDecoder().decode(output.stdout).trim(),
      "Permissionless evaluator Worker timed out",
    );
  });

  it("reports all batches once from a single collection", async () => {
    await withTempDir(async (dir) => {
      const runs: string[] = [];
      const reports: string[][] = [];
      await runShardBatches(dir, batches, async (args) => {
        assert(args.includes(`--coverage=${dir}`));
        runs.push(args.at(-1)!);
        await Deno.writeTextFile(`${dir}/${runs.length}.json`, "{}");
      }, async (path) => {
        reports.push((await Array.fromAsync(Deno.readDir(path))).map((f) => f.name).sort());
      });
      assertEquals(runs, ["a.test.ts", "b.test.ts"]);
      assertEquals(reports, [["1.json", "2.json"]]);
    });
  });

  it("names and preserves every malformed profile without rerunning tests", async () => {
    await withTempDir(async (dir) => {
      let runs = 0;
      const error = await assertRejects(
        () =>
          runShardBatches(dir, batches, async () => {
            await Deno.writeTextFile(`${dir}/${++runs}.json`, runs === 1 ? "" : '{"scriptId":');
          }),
        Error,
        "1.json",
      );
      assert(error instanceof Error);
      assertStringIncludes(error.message, "2.json");
      assertEquals(runs, 2);
      assertEquals(await Deno.readTextFile(`${dir}/1.json`), "");
      assertEquals(await Deno.readTextFile(`${dir}/2.json`), '{"scriptId":');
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
  for (
    const phase of [
      "framework preload",
      "module evaluation",
      "test execution",
      "blocked worker",
    ] as const
  ) {
    it(`fails once with a composer diagnostic during ${phase}`, async () => {
      await withTempDir(async (fixture) => {
        const stalled = join(fixture, "chat-composer.shared-context.test.tsx");
        const preload = join(fixture, "framework.ts");
        const hang = `async function stalledComposer() {
          await new Promise<void>(() => setInterval(() => {}, 1_000));
        }`;
        const blocked = phase === "blocked worker";
        await Deno.writeTextFile(
          preload,
          phase === "framework preload" ? `${hang}\nawait stalledComposer();` : "",
        );
        const sources = {
          "framework preload": 'Deno.test("composer", () => {});',
          "module evaluation": `${hang}\nawait stalledComposer();`,
          "test execution": `${hang}\nDeno.test("composer", stalledComposer);`,
          "blocked worker": `Deno.test("blocked", () => {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          });`,
        };
        await Deno.writeTextFile(stalled, sources[phase]);

        let output = "";
        let runs = 0;
        await assertRejects(
          () =>
            runShardBatches(
              join(fixture, "coverage"),
              [[stalled]],
              async (args, env, signal) => {
                runs++;
                // Replace the framework dependency graph, preserving CI preload order.
                assert(signal);
                const result = await new Deno.Command(Deno.execPath(), {
                  args: [
                    "test",
                    "--no-config",
                    ...args.slice(1).map((arg) =>
                      arg === "--preload=src/testing/preload.ts" ? `--preload=${preload}` : arg
                    ),
                  ],
                  env,
                  signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
                }).output();
                output += new TextDecoder().decode(result.stdout) +
                  new TextDecoder().decode(result.stderr);
                signal.throwIfAborted();
                if (!result.success) throw new Error("coverage child failed");
              },
              undefined,
              {
                intervalMs: blocked ? 25 : 2_000,
                timeoutMs: 500,
                warn: (line) => output += line,
              },
            ),
          Error,
          blocked ? "Coverage file timed out" : "coverage child failed",
        );
        assertEquals(runs, 1);
        assertStringIncludes(output, "Coverage file timed out");
        assertStringIncludes(output, "chat-composer.shared-context.test.tsx");
        if (blocked) {
          assertStringIncludes(output, "Last worker checkpoint");
        } else {
          assertStringIncludes(output, "at stalledComposer");
          assertStringIncludes(
            output,
            phase === "framework preload"
              ? "framework.ts:2:"
              : "chat-composer.shared-context.test.tsx:2:",
          );
        }
      });
    });
  }

  it("distinguishes a stuck worker from queued files and excludes finished files", async () => {
    await withTempDir(async (fixture) => {
      const passed = join(fixture, "a-passed.test.ts");
      const empty = join(fixture, "b-empty.test.ts");
      const stalled = join(fixture, "z-stalled.test.ts");
      const ready = join(fixture, "stalled.ready");
      const queued = join(fixture, "queued.test.ts");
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
      await assertRejects(
        () =>
          runShardBatches(
            join(fixture, "coverage"),
            [[passed, empty, stalled, queued]],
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
        `Expected the stalled worker before child exit. Last diagnostic: ${lastDiagnostic}; stderr: ${childStderr}`,
      );
      assertEquals(runs, 1);
      assertStringIncludes(diagnostic, `Started but not unloaded (1):\n  ${stalled}`);
      assertStringIncludes(diagnostic, `No start marker (1):\n  ${queued}`);
      assert(progressDir);
      await assertRejects(() => Deno.stat(progressDir!), Deno.errors.NotFound);
    });
  });
});
