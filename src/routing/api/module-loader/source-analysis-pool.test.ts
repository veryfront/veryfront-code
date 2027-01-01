import "#veryfront/schemas/_test-setup.ts";
import { FakeTime } from "#std/testing/time";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { type SourceCheckReuse, validateHTTPImports } from "./http-validator.ts";
import {
  __resetMemoryLimitWarningForTests,
  type AnalysisWorker,
  backgroundBuildKey,
  createDenoAnalysisWorker,
  DEFAULT_PROJECT_BUILD_LIMITS,
  ProjectBuildLimiter,
  ProjectBuildLimitError,
  warnOnceWithoutMemoryLimit,
} from "./source-analysis-pool.ts";
import {
  type ImportMetaSites,
  locateImportMetaSites,
  rewriteImportMetaLocations,
  type SourceCapabilityAnalysis,
} from "./source-capability-analyzer.ts";

const EMPTY_ANALYSIS: SourceCapabilityAnalysis = {
  hasDynamicCodeGeneration: false,
  onlyReadsVariableKeys: false,
  workers: [],
  moduleSpecifiers: [],
  hasUnconstrainedDynamicImport: false,
  hasDynamicImport: false,
  usesImportMeta: false,
  usesJsx: false,
};

const NO_IMPORT_META: ImportMetaSites = { sites: [], unsupported: false };

/** A fake worker whose analyses finish only when the test says so. */
class ControlledWorkers {
  readonly started: string[] = [];
  readonly located: string[] = [];
  terminated = 0;
  private readonly pending = new Map<string, () => void>();

  readonly factory = (): AnalysisWorker => ({
    analyze: (source) => {
      this.started.push(source);
      return new Promise((resolve) => {
        this.pending.set(source, () => resolve(EMPTY_ANALYSIS));
      });
    },
    analyzePatterns: () => Promise.resolve(null),
    locateImportMeta: (source) => {
      this.located.push(source);
      return new Promise((resolve) => {
        this.pending.set(source, () => resolve(NO_IMPORT_META));
      });
    },
    terminate: () => {
      this.terminated++;
    },
  });

  finish(source: string): void {
    const resolve = this.pending.get(source);
    assert(resolve, `analysis of ${source} has not started`);
    this.pending.delete(source);
    resolve();
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Source the capability analysis takes a while on: each line reads every value
 * the variable had before, and the analysis cost grows faster than the source.
 */
function heavySource(lines: number): string {
  return `export const f = (q) => { let s = q;\n${
    "s = s.replace(/a/, 'b').trim();\n".repeat(lines)
  }return s; };\n`;
}

describe("ProjectBuildLimiter", () => {
  it("tells builds that a request needs from those that none waits for", async () => {
    const limiter = new ProjectBuildLimiter({ maxConcurrentBuildsPerProject: 1 }, null);
    const background = Promise.withResolvers<void>();
    const needed = Promise.withResolvers<void>();
    const spare = limiter.run(backgroundBuildKey("project:a"), () => background.promise);
    assertEquals(limiter.hasForegroundBuilds, false);
    // The other build takes no place of the project's own.
    const build = limiter.run("project:a", () => needed.promise);
    assertEquals(limiter.hasForegroundBuilds, true);
    needed.resolve();
    await build;
    assertEquals(limiter.hasForegroundBuilds, false);
    background.resolve();
    await spare;
    limiter.close();
  });

  it("checks a module that is too complex once per project and content", async () => {
    const refusal: SourceCapabilityAnalysis = {
      ...EMPTY_ANALYSIS,
      hasDynamicCodeGeneration: true,
      tooComplex: true,
    };
    const checked: string[] = [];
    const limiter = new ProjectBuildLimiter({}, () => ({
      analyze: (source) => {
        checked.push(source);
        return Promise.resolve(source.startsWith("huge") ? refusal : EMPTY_ANALYSIS);
      },
      analyzePatterns: () => Promise.resolve(null),
      locateImportMeta: () => Promise.resolve(NO_IMPORT_META),
      terminate: () => {},
    }));
    const check = (project: string, source: string, commonJS?: boolean) =>
      limiter.run(
        project,
        ({ analyze }) => analyze(source, commonJS === undefined ? {} : { commonJS }),
      );
    try {
      assertEquals((await check("project:a", "huge 1"))?.tooComplex, true);
      assertEquals((await check("project:a", "huge 1"))?.tooComplex, true);
      assertEquals(checked, ["huge 1"]);
      // Other content, another reading and another project are checked anew.
      await check("project:a", "huge 2");
      await check("project:a", "huge 1", true);
      await check("project:b", "huge 1");
      await check("project:a", "small");
      await check("project:a", "small");
      assertEquals(checked, ["huge 1", "huge 2", "huge 1", "huge 1", "small", "small"]);
    } finally {
      limiter.close();
    }
  });

  it("analyzes large modules of two projects at once and ends their workers", async () => {
    const workers = new ControlledWorkers();
    const limiter = new ProjectBuildLimiter({}, workers.factory);
    const large = (name: string) => name.padEnd(200_000);
    const check = (project: string, source: string) =>
      limiter.run(project, ({ analyze }) => analyze(source, {}));
    try {
      const builds = [
        check("project:a", large("a1")),
        check("project:a", large("a2")),
        check("project:b", large("b")),
      ];
      await tick();
      // A slow module of one project leaves the other worker to the others.
      assertEquals(workers.started, [large("a1"), large("b")]);
      workers.finish(large("b"));
      await tick();
      assertEquals(workers.started.length, 2);
      assertEquals(workers.terminated, 1);
      workers.finish(large("a1"));
      await tick();
      assertEquals(workers.terminated, 2);
      workers.finish(large("a2"));
      await Promise.all(builds);
    } finally {
      limiter.close();
    }
  });

  it("warns once when workers have no memory limit", () => {
    __resetMemoryLimitWarningForTests();
    const warnings: string[] = [];
    try {
      warnOnceWithoutMemoryLimit((message) => warnings.push(message));
      warnOnceWithoutMemoryLimit((message) => warnings.push(message));
      assertEquals(warnings.length, 1);
    } finally {
      __resetMemoryLimitWarningForTests();
    }
  });

  it("limits the memory of a real worker", { ignore: !isDeno }, async () => {
    __resetMemoryLimitWarningForTests();
    const worker = createDenoAnalysisWorker();
    try {
      assert(await worker.analyze("export const GET = () => 1;", {}));
      // A worker without the limit would have used up the only warning.
      const warnings: string[] = [];
      warnOnceWithoutMemoryLimit((message) => warnings.push(message));
      assertEquals(warnings.length, 1);
    } finally {
      worker.terminate();
      __resetMemoryLimitWarningForTests();
    }
  });

  it("fails a build past its budget with a typed error and stops its worker", async () => {
    const workers = new ControlledWorkers();
    const limiter = new ProjectBuildLimiter({ buildBudgetMs: 30 }, workers.factory);
    try {
      const error = await assertRejects(
        () => limiter.run("project:a", ({ analyze }) => analyze("never-finishes", {})),
        ProjectBuildLimitError,
      );
      assertEquals((error as ProjectBuildLimitError).status, 503);
      assertEquals(workers.terminated, 1);

      // The worker slot was handed back: another build can still analyze.
      const next = limiter.run("project:a", ({ analyze }) => analyze("after", {}));
      await tick();
      workers.finish("after");
      assertEquals(await next, EMPTY_ANALYSIS);
    } finally {
      limiter.close();
    }
  });

  it("counts the time before a build towards its budget", async () => {
    const limiter = new ProjectBuildLimiter({ maxConcurrentBuildsPerProject: 1 });
    const hold = Promise.withResolvers<void>();
    const budgetMs = DEFAULT_PROJECT_BUILD_LIMITS.buildBudgetMs;
    let started = 0;
    const build = () => Promise.resolve(++started);
    try {
      const running = limiter.run("project:a", () => hold.promise);
      // Almost out of time: it gives up in the queue and never starts.
      await assertRejects(
        () => limiter.run("project:a", build, performance.now() - budgetMs + 20),
        ProjectBuildLimitError,
      );
      // The place frees after the time is over, but before the timer could run.
      const late = limiter.run("project:a", build, performance.now() - budgetMs + 5);
      const refused = assertRejects(() => late, ProjectBuildLimitError);
      const until = performance.now() + 10;
      while (performance.now() < until);
      hold.resolve();
      await running;
      await refused;
      // Out of time: it does not take the free place.
      await assertRejects(
        () => limiter.run("project:a", build, performance.now() - budgetMs),
        ProjectBuildLimitError,
      );
      assertEquals(started, 0);
      assertEquals(await limiter.run("project:a", build), 1);
    } finally {
      hold.resolve();
      limiter.close();
    }
  });

  /** Workers whose first check answers at once and whose second one is `check`. */
  function patternWorkers(
    check: (source: string) => Promise<SourceCapabilityAnalysis | null>,
    firstMs = 0,
  ) {
    const seen = { checked: [] as string[], terminated: 0 };
    const factory = (): AnalysisWorker => ({
      analyze: () => new Promise((resolve) => setTimeout(() => resolve(EMPTY_ANALYSIS), firstMs)),
      analyzePatterns: (source) => {
        seen.checked.push(source);
        return check(source);
      },
      locateImportMeta: () => Promise.resolve(NO_IMPORT_META),
      terminate: () => {
        seen.terminated++;
      },
    });
    return { seen, factory };
  }

  it("says without a worker whether a module needs a second check", async () => {
    const limiter = new ProjectBuildLimiter({}, null);
    const needs = await limiter.run("project-a", async ({ analyze }) => [
      (await analyze("export const a = 1;", {}))?.hasPatterns,
      (await analyze("export const { a: { b } } = c;", {}))?.hasPatterns,
    ]);
    assertEquals(needs, [false, true]);
  });

  it("stops a second check at its limit and keeps the first answer", async () => {
    const { seen, factory } = patternWorkers(() => new Promise(() => {}));
    const limiter = new ProjectBuildLimiter({ patternCheckMs: 20 }, factory);
    try {
      const scan = await limiter.run(
        "project:a",
        ({ analyze }) => validateHTTPImports("export {};", [], { analyze }),
      );
      assertEquals(scan.specifiers, []);
      assertEquals(seen, { checked: ["export {};"], terminated: 1 });
    } finally {
      limiter.close();
    }
  });

  it("limits all second checks of a build together", async () => {
    using time = new FakeTime(0);
    // Budget accounting and timers must advance on the same controlled clock.
    const originalNow = performance.now;
    performance.now = () => time.now;
    const { seen, factory } = patternWorkers(() => new Promise(() => {}));
    const limiter = new ProjectBuildLimiter(
      { patternCheckMs: 30, patternChecksPerBuildMs: 45 },
      () => ({ ...factory(), analyze: () => Promise.resolve(EMPTY_ANALYSIS) }),
    );
    const build = () =>
      limiter.run("project:a", async ({ analyze }) => {
        for (const source of ["1", "2", "3", "4"]) {
          await validateHTTPImports(source, [], { analyze });
        }
      });
    try {
      // Each build gets a fresh 45 ms budget, shared by all its second checks.
      for (let iteration = 0; iteration < 2; iteration++) {
        const previous = seen.checked.slice();
        let finished = false;
        const pending = build().then(() => {
          finished = true;
        });
        await time.runMicrotasks();
        assertEquals(seen.checked, [...previous, "1"]);
        await time.tickAsync(29);
        await time.runMicrotasks();
        assertEquals(seen.checked, [...previous, "1"]);
        assertEquals(finished, false);
        await time.tickAsync(1);
        await time.runMicrotasks();
        assertEquals(seen.checked, [...previous, "1", "2"]);
        await time.tickAsync(14);
        await time.runMicrotasks();
        assertEquals(finished, false);
        await time.tickAsync(1);
        await time.runMicrotasks();
        assertEquals(finished, true);
        await pending;
        assertEquals(seen.checked, [...previous, "1", "2"]);
      }
      assertEquals(seen.checked, ["1", "2", "1", "2"]);
    } finally {
      limiter.close();
      performance.now = originalNow;
    }
  });

  /** Has a result for everything, and lists what it was asked. */
  function knowsAll() {
    const asked: string[] = [];
    const reuse: SourceCheckReuse = (_task, source) => {
      asked.push(source);
      return Promise.resolve(EMPTY_ANALYSIS);
    };
    return { asked, reuse };
  }

  it("gives a build past its limit no earlier result", async () => {
    const limiter = new ProjectBuildLimiter({ buildBudgetMs: 20 }, null);
    const { asked, reuse } = knowsAll();
    const { promise: late, resolve } = Promise.withResolvers<unknown[]>();
    await assertRejects(
      () =>
        limiter.run("project:a", async ({ analyze, signal }) => {
          assertEquals(await analyze("1", {}, reuse), EMPTY_ANALYSIS);
          await new Promise<void>((stop) => {
            signal.addEventListener("abort", () => {
              const refused = analyze("2", {}, reuse).catch((error: unknown) => error);
              resolve(Promise.all([refused, analyze.analyzePatterns("2", {}, reuse)]));
              stop();
            }, { once: true });
          });
        }),
      ProjectBuildLimitError,
    );
    const [refused, patterns] = await late;
    assert(refused instanceof ProjectBuildLimitError);
    assertEquals(patterns, null);
    assertEquals(asked, ["1"]);
  });

  it("takes no earlier result once the time for second checks is used up", async () => {
    const { factory } = patternWorkers(() => new Promise(() => {}));
    const limiter = new ProjectBuildLimiter({ patternChecksPerBuildMs: 20 }, factory);
    const { asked, reuse } = knowsAll();
    try {
      await limiter.run("project:a", async ({ analyze }) => {
        assertEquals(await analyze.analyzePatterns("1", {}, reuse), EMPTY_ANALYSIS);
        assertEquals(await analyze.analyzePatterns("hangs", {}), null);
        assertEquals(await analyze.analyzePatterns("2", {}, reuse), null);
      });
      assertEquals(asked, ["1"]);
    } finally {
      limiter.close();
    }
  });

  it("keeps the first answer when the time for second checks ends during a lookup", async () => {
    const limiter = new ProjectBuildLimiter({ patternChecksPerBuildMs: 20 }, null);
    const reuse: SourceCheckReuse = (_task, _source, _options, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("out of time")), { once: true });
      });
    const patterns = await limiter.run(
      "project:a",
      ({ analyze }) => analyze.analyzePatterns("1", {}, reuse),
    );
    assertEquals(patterns, null);
  });

  it("ends a build on time after a second check that was quicker than allowed", async () => {
    const { factory } = patternWorkers(() =>
      new Promise((resolve) => setTimeout(() => resolve(null), 80))
    );
    const limiter = new ProjectBuildLimiter(
      { buildBudgetMs: 60, patternChecksPerBuildMs: 3_000 },
      factory,
    );
    const started = performance.now();
    try {
      await assertRejects(
        () =>
          limiter.run("project:a", async ({ analyze }) => {
            await validateHTTPImports("1", [], { analyze });
            await new Promise(() => {});
          }),
        ProjectBuildLimitError,
      );
      assert(performance.now() - started < 1_500);
    } finally {
      limiter.close();
    }
  });

  it("does not take the time a second check waits for a worker", async () => {
    const { seen, factory } = patternWorkers(() => Promise.resolve(null));
    const limiter = new ProjectBuildLimiter(
      { buildBudgetMs: 60, patternChecksPerBuildMs: 150, maxWorkers: 1 },
      () => ({ ...factory(), locateImportMeta: () => new Promise(() => {}) }),
    );
    try {
      const scan = await limiter.run("project:a", async ({ analyze }) => {
        const analysis = await analyze("1", {});
        // Another project holds the only worker from here on.
        limiter.sharedImportMetaLocator("project:b", 10_000)("busy").catch(() => {});
        return await validateHTTPImports("1", [], {
          analyze: Object.assign(() => Promise.resolve(analysis), {
            analyzePatterns: analyze.analyzePatterns,
          }),
        });
      });
      assertEquals(scan.specifiers, []);
      assertEquals(seen.checked, []);
    } finally {
      limiter.close();
    }
  });

  it("does not take the time of second checks from a build's budget", async () => {
    const slow = () => new Promise<null>((resolve) => setTimeout(() => resolve(null), 150));
    const { seen, factory } = patternWorkers(slow, 60);
    const limiter = new ProjectBuildLimiter({ buildBudgetMs: 250 }, factory);
    try {
      await limiter.run("project:a", async ({ analyze }) => {
        for (const source of ["1", "2"]) await validateHTTPImports(source, [], { analyze });
      });
      assertEquals(seen.checked, ["1", "2"]);
      // Everything else still ends on time.
      await assertRejects(
        () => limiter.run("project:a", () => new Promise(() => {})),
        ProjectBuildLimitError,
      );
    } finally {
      limiter.close();
    }
  });

  it("runs both checks on a real worker", { ignore: !isDeno }, async () => {
    const limiter = new ProjectBuildLimiter({
      patternCheckMs: 30_000,
      patternChecksPerBuildMs: 60_000,
    });
    const check = (source: string) =>
      limiter.run("project:a", ({ analyze }) => validateHTTPImports(source, [], { analyze }));
    try {
      await check("const { a: { b } } = { a: { b: 1 } }; export { b };");
      await assertRejects(
        () => check("const { a: { b } } = { a: { b: require } }; b(globalThis.name);"),
        Error,
        "handler build failed",
      );
    } finally {
      limiter.close();
    }
  });

  it("queues a project's builds behind its own and refuses past the queue bound", async () => {
    const workers = new ControlledWorkers();
    const limiter = new ProjectBuildLimiter(
      { maxConcurrentBuildsPerProject: 1, maxQueuedBuildsPerProject: 1, maxWorkersPerProject: 2 },
      workers.factory,
    );
    try {
      const first = limiter.run("project:a", ({ analyze }) => analyze("a1", {}));
      const second = limiter.run("project:a", ({ analyze }) => analyze("a2", {}));
      await assertRejects(
        () => limiter.run("project:a", ({ analyze }) => analyze("a3", {})),
        ProjectBuildLimitError,
      );
      // Another project is not behind project A's queue.
      const other = limiter.run("project:b", ({ analyze }) => analyze("b1", {}));
      await tick();
      assertEquals(workers.started, ["a1", "b1"]);

      workers.finish("b1");
      await other;
      workers.finish("a1");
      await first;
      await tick();
      assertEquals(workers.started, ["a1", "b1", "a2"]);
      workers.finish("a2");
      await second;
    } finally {
      limiter.close();
    }
  });

  it("does not start a build's queued analyses after its budget runs out", async () => {
    const workers = new ControlledWorkers();
    const limiter = new ProjectBuildLimiter(
      { buildBudgetMs: 30, maxWorkers: 1, maxWorkersPerProject: 1 },
      workers.factory,
    );
    try {
      // One analysis runs; two queue behind it. The running job's abort
      // handler frees its worker before the queued jobs hear the abort.
      await assertRejects(
        () =>
          limiter.run(
            "project:a",
            ({ analyze }) => Promise.all(["a1", "a2", "a3"].map((source) => analyze(source, {}))),
          ),
        ProjectBuildLimitError,
      );
      await tick();
      assertEquals(workers.started, ["a1"]);
      assertEquals(workers.terminated, 1);

      // The worker slot is free for the next build at once.
      const other = limiter.run("project:b", ({ analyze }) => analyze("b1", {}));
      await tick();
      assertEquals(workers.started, ["a1", "b1"]);
      workers.finish("b1");
      assertEquals(await other, EMPTY_ANALYSIS);
    } finally {
      limiter.close();
    }
  });

  it("releases the project's slot when a build throws synchronously", async () => {
    const workers = new ControlledWorkers();
    const limiter = new ProjectBuildLimiter(
      { maxConcurrentBuildsPerProject: 1, maxQueuedBuildsPerProject: 0 },
      workers.factory,
    );
    try {
      await assertRejects(
        () =>
          limiter.run("project:a", () => {
            throw new TypeError("build setup failed");
          }),
        TypeError,
        "build setup failed",
      );
      // With no queue, a leaked slot would refuse this build outright.
      const next = limiter.run("project:a", ({ analyze }) => analyze("after-throw", {}));
      await tick();
      workers.finish("after-throw");
      assertEquals(await next, EMPTY_ANALYSIS);
    } finally {
      limiter.close();
    }
  });

  it("still validates in-process when the runtime cannot start a worker", async () => {
    let attempts = 0;
    const limiter = new ProjectBuildLimiter({}, () => {
      attempts++;
      throw new Error("workers unavailable");
    });
    try {
      const scan = await limiter.run(
        "project:a",
        ({ analyze }) =>
          validateHTTPImports("export const GET = () => new Response('ok');", [], {
            commonJS: false,
            analyze,
          }),
      );
      assertEquals(scan.specifiers, []);
      await assertRejects(
        () =>
          limiter.run(
            "project:a",
            ({ analyze }) =>
              validateHTTPImports('import "https://blocked.example/x.js";', [], {
                commonJS: false,
                analyze,
              }),
          ),
        Error,
        "blocked by allow-list",
      );
      assertEquals(attempts, 1);
    } finally {
      limiter.close();
    }
  });

  it("dispatches analyses round-robin so one project cannot hold every worker", async () => {
    const workers = new ControlledWorkers();
    const limiter = new ProjectBuildLimiter(
      { maxWorkers: 2, maxWorkersPerProject: 1 },
      workers.factory,
    );
    try {
      const flood = limiter.run(
        "project:a",
        ({ analyze }) => Promise.all(["a1", "a2", "a3"].map((source) => analyze(source, {}))),
      );
      await tick();
      const other = limiter.run("project:b", ({ analyze }) => analyze("b1", {}));
      await tick();
      // Project A holds one worker; project B gets the other at once.
      assertEquals(workers.started, ["a1", "b1"]);

      workers.finish("b1");
      await other;
      for (const source of ["a1", "a2", "a3"]) {
        await tick();
        workers.finish(source);
      }
      await flood;
    } finally {
      limiter.close();
    }
  });

  it("locates import.meta reads on a worker, within the project's worker share", async () => {
    const workers = new ControlledWorkers();
    const limiter = new ProjectBuildLimiter({ maxWorkers: 2 }, workers.factory);
    try {
      const build = limiter.run("project:a", async ({ analyze }) => {
        const locate = analyze.locateImportMeta;
        assert(locate, "a server build carries its import.meta locator");
        return await Promise.all([locate("first"), locate("second")]);
      });
      await tick();
      // One project holds one worker: the second parse waits for the first.
      assertEquals(workers.located, ["first"]);
      workers.finish("first");
      await tick();
      assertEquals(workers.located, ["first", "second"]);
      workers.finish("second");
      assertEquals(await build, [NO_IMPORT_META, NO_IMPORT_META]);
    } finally {
      limiter.close();
    }
  });

  it("stops a worker locating import.meta reads when the build's budget runs out", async () => {
    const workers = new ControlledWorkers();
    const limiter = new ProjectBuildLimiter({ buildBudgetMs: 30 }, workers.factory);
    try {
      await assertRejects(
        () =>
          limiter.run(
            "project:a",
            ({ analyze }) => analyze.locateImportMeta?.("never-finishes") ?? Promise.resolve(null),
          ),
        ProjectBuildLimitError,
      );
      assertEquals(workers.located, ["never-finishes"]);
      assertEquals(workers.terminated, 1);
    } finally {
      limiter.close();
    }
  });

  it("locates import.meta reads in-process when the runtime cannot start a worker", async () => {
    const limiter = new ProjectBuildLimiter({}, () => {
      throw new Error("workers are unavailable");
    });
    try {
      const source = `export const here = import.meta.url;`;
      const located = await limiter.run(
        "project:a",
        ({ analyze }) => analyze.locateImportMeta?.(source) ?? Promise.resolve(null),
      );
      assertEquals(located, await locateImportMetaSites(source));
      assertEquals(located?.sites.length, 1);
    } finally {
      limiter.close();
    }
  });

  it(
    "rewrites import.meta through a real worker exactly as it does in-process",
    { ignore: !isDeno },
    async () => {
      const limiter = new ProjectBuildLimiter();
      try {
        const moduleUrl = "file:///project/lib/helper.ts";
        const source = [
          `export const url = import.meta.url;`,
          `export const dir = import.meta.dirname;`,
          `export const file = import.meta.filename;`,
          `export const asset = import.meta.resolve("./asset.txt");`,
          `export const text = "import.meta.url";`,
        ].join("\n");
        let locatedOnWorker = 0;
        const viaWorker = await limiter.run("project:a", ({ analyze }) => {
          const locate = analyze.locateImportMeta;
          assert(locate);
          return rewriteImportMetaLocations(
            source,
            moduleUrl,
            undefined,
            undefined,
            undefined,
            undefined,
            (text) => {
              locatedOnWorker++;
              return locate(text);
            },
          );
        });
        assertEquals(locatedOnWorker, 1);
        assertEquals(viaWorker, await rewriteImportMetaLocations(source, moduleUrl));
        assert(viaWorker?.includes(JSON.stringify("file:///project/lib/asset.txt")));
        // An unparseable module is refused on a worker as it is in-process.
        const unparseable = await limiter.run(
          "project:a",
          ({ analyze }) =>
            analyze.locateImportMeta?.(`const broken = import.meta.url +;`) ??
              Promise.resolve(undefined),
        );
        assertEquals(unparseable, null);
      } finally {
        limiter.close();
      }
    },
  );

  it(
    "keeps the event loop responsive for another project while one project's analysis is heavy",
    { ignore: !isDeno },
    async () => {
      const limiter = new ProjectBuildLimiter({ buildBudgetMs: 120_000 });
      try {
        const heavy = heavySource(150);
        let maxLagMs = 0;
        let last = performance.now();
        const probe = setInterval(() => {
          const now = performance.now();
          maxLagMs = Math.max(maxLagMs, now - last - 10);
          last = now;
        }, 10);

        let heavyDoneAt = 0;
        const started = performance.now();
        const heavyBuild = limiter.run(
          "project:a",
          ({ analyze }) => validateHTTPImports(heavy, [], { commonJS: false, analyze }),
        ).then(() => {
          heavyDoneAt = performance.now();
        });
        // Let project A's worker start before project B arrives.
        await new Promise((resolve) => setTimeout(resolve, 50));
        await limiter.run(
          "project:b",
          ({ analyze }) =>
            validateHTTPImports("export const GET = () => new Response('b');", [], {
              commonJS: false,
              analyze,
            }),
        );
        const otherDoneAt = performance.now();
        await heavyBuild;
        clearInterval(probe);

        assert(heavyDoneAt - started > 500, "the heavy analysis must take long enough to matter");
        assert(otherDoneAt < heavyDoneAt, "project B must not wait for project A's build");
        assert(maxLagMs < 400, `event loop stalled for ${Math.round(maxLagMs)} ms`);
      } finally {
        limiter.close();
      }
    },
  );
});
