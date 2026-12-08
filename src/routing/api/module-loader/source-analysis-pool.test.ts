import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { validateHTTPImports } from "./http-validator.ts";
import {
  type AnalysisWorker,
  ProjectBuildLimiter,
  ProjectBuildLimitError,
} from "./source-analysis-pool.ts";
import type { SourceCapabilityAnalysis } from "./source-capability-analyzer.ts";

const EMPTY_ANALYSIS: SourceCapabilityAnalysis = {
  hasDynamicCodeGeneration: false,
  workers: [],
  moduleSpecifiers: [],
  hasUnconstrainedDynamicImport: false,
  hasDynamicImport: false,
  usesImportMeta: false,
  usesJsx: false,
};

/** A fake worker whose analyses finish only when the test says so. */
class ControlledWorkers {
  readonly started: string[] = [];
  terminated = 0;
  private readonly pending = new Map<string, () => void>();

  readonly factory = (): AnalysisWorker => ({
    analyze: (source) => {
      this.started.push(source);
      return new Promise((resolve) => {
        this.pending.set(source, () => resolve(EMPTY_ANALYSIS));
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
 * Source the capability analysis takes seconds on: each binding's object
 * reads the previous binding, and the analysis cost grows superlinearly.
 */
function heavySource(bindings: number): string {
  let source = "const o0 = { a: 1 };\n";
  for (let i = 1; i < bindings; i++) {
    source += `const o${i} = { a: o${i - 1}.a, b: o${i - 1} };\n`;
  }
  return `${source}export default o${bindings - 1};\n`;
}

describe("ProjectBuildLimiter", () => {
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

  it(
    "keeps the event loop responsive for another project while one project's analysis is heavy",
    { ignore: !isDeno },
    async () => {
      const limiter = new ProjectBuildLimiter({ buildBudgetMs: 120_000 });
      try {
        const heavy = heavySource(170);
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
