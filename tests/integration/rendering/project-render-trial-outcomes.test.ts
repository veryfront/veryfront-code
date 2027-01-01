import {
  getCurrentRequestContext,
  runWithRequestContext,
} from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { __subscribeLogRecordEmitter, type LogEntry } from "#veryfront/utils/logger/logger.ts";
import { ProjectIsolationManager } from "#veryfront/server/runtime-handler/project-isolation.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { spy } from "#std/testing/mock";
import { FakeTime } from "#std/testing/time";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import {
  PERMISSION_DENIED,
  SECURITY_VIOLATION,
  SERVICE_OVERLOADED,
  TIMEOUT_ERROR,
} from "#veryfront/errors";
import { notFound, redirect } from "#veryfront/data/helpers.ts";
import {
  ProvisionalRender,
  ProvisionalRenderGate,
} from "#veryfront/security/sandbox/provisional-render.ts";
import {
  __resetPoolForTests,
  WorkerPoolLimitError,
  WorkerStartingError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import {
  ModuleNotBuiltError,
  ProjectBuildLimitError,
} from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import {
  isolatedRenderUnsupported,
  ProjectRenderError,
} from "#veryfront/rendering/isolated-worker-render.ts";
import {
  PREVIEW_RENDER_STAGES_ENV,
  PROJECT_RENDER_STAGES_ENV,
} from "#veryfront/rendering/project-render-stage.ts";
import { PreviewPageChecks } from "#veryfront/rendering/preview-page-checks.ts";
import { environmentCacheSuffix } from "#veryfront/rendering/environment-cache-suffix.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { Renderer } from "#veryfront/rendering/renderer.ts";
import { ReleaseCheckQueue } from "#veryfront/rendering/release-check-queue.ts";
import {
  __resetRenderTrialsForTests,
  __setRenderTrialSinkForTests,
  parseRenderTrialTimeout,
  recentRenderTrialFailure,
  recordCheckedPreviewPage,
  recordEditedPreviewPage,
  recordReadyPages,
  RENDER_TRIAL_TIMEOUT_ENV,
  startRenderTrial,
  type TrialRenderOptions,
} from "#veryfront/rendering/project-render-trial.ts";
import {
  __setServerLoadForTests,
  __spareBuildForTests,
  BuildTime,
  type GiveWay,
  runInSpareTime,
} from "#veryfront/rendering/spare-build.ts";
import { TimeoutError } from "#veryfront/rendering/utils/stream-utils.ts";

const RELEASE = { projectId: "one", releaseId: "release-1" };
const PAGE = {
  ...RELEASE,
  projectSlug: "one-slug",
  environment: "production",
  path: "/one/pages/index.tsx",
  page: "pages/index.tsx",
  /** Right now, whenever a try starts. */
  get startedAt() {
    return performance.now();
  },
};

describe("rendering/project-render-trial", () => {
  let logged: Record<string, unknown>[] = [];

  beforeEach(() => {
    logged = [];
    setEnv(PROJECT_RENDER_STAGES_ENV, "one:trial,two:check");
    Deno.env.set("WORKER_ISOLATION_PROCESS", "1");
    Deno.env.set("WORKER_ISOLATION_PROCESS_LAUNCHER", "/usr/bin/env");
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    __setRenderTrialSinkForTests((_message, context) => logged.push(context));
    recordReadyPages(RELEASE, [PAGE.path]);
  });

  afterEach(async () => {
    await __resetPoolForTests();
    deleteEnv(PROJECT_RENDER_STAGES_ENV);
    deleteEnv(RENDER_TRIAL_TIMEOUT_ENV);
    Deno.env.delete("WORKER_ISOLATION_PROCESS");
    Deno.env.delete("WORKER_ISOLATION_PROCESS_LAUNCHER");
    Deno.env.delete("WORKER_ISOLATION_ENABLED");
    __setRenderTrialSinkForTests(undefined);
    __resetRenderTrialsForTests();
  });

  /** A render that a worker began, or only accepted, before it ended with `outcome`. */
  function inWorker(outcome: () => unknown, begun = true, gate = createGate()) {
    return ({ provisional }: TrialRenderOptions) => {
      gate.add(provisional, () => begun);
      return Promise.resolve().then(outcome);
    };
  }

  function createGate(): ProvisionalRenderGate {
    return new ProvisionalRenderGate({ onClose: () => {}, onRefused: () => {} });
  }

  function fail(error: unknown): () => never {
    return () => {
      throw error;
    };
  }

  /** The outcome of one try that ends with `error`, and whether the page is tried again. */
  async function tryWith(error: unknown, begun: boolean) {
    const trial = startRenderTrial(PAGE);
    assert(trial);
    assertEquals(await trial.run(inWorker(fail(error), begun)), undefined);
    trial.renderedHere();
    const { outcome, reason } = logged.at(-1)!;
    return { outcome, reason, again: startRenderTrial(PAGE) !== undefined };
  }

  describe("times", () => {
    const names = ["outcome", "renderMs", "buildMs"];
    const lastTimes = () => names.map((name) => logged.at(-1)![name]);

    it("logs how long the worker had the page, and its slowest build", async () => {
      using time = new FakeTime();
      recordReadyPages(RELEASE, [PAGE.path], new Map([[PAGE.path, 7_000]]));
      recordReadyPages(RELEASE, [PAGE.path], new Map([[PAGE.path, 20]]));
      const render = (outcome: () => unknown, begun = true) => (options: TrialRenderOptions) => {
        const result = inWorker(() => {
          time.tick(40);
          options.onRender?.("end");
          // Making the document is not the worker's time.
          time.tick(500);
          return outcome();
        }, begun)(options);
        options.onRender?.("start");
        return result;
      };
      assert(await startRenderTrial(PAGE)!.run(render(() => "shown")));
      assertEquals(lastTimes(), ["rendered", 40, 7_000]);

      const late = startRenderTrial(PAGE)!;
      await late.run(render(fail(new WorkerPoolLimitError("project_queue_full", "full")), false));
      late.renderedHere();
      assertEquals(lastTimes(), ["not-started", undefined, 7_000]);

      const broken = startRenderTrial(PAGE)!;
      await broken.run(render(fail(new ProjectRenderError({ name: "Error", message: "no" }))));
      broken.renderedHere();
      assertEquals(lastTimes(), ["failed", 40, 7_000]);
    });

    it("counts no time in which a build gives way", async () => {
      using time = new FakeTime();
      const wait = (ms: number) => () => {
        time.tick(ms);
        return Promise.resolve();
      };
      const build = new BuildTime();
      const signal = new AbortController().signal;
      for (let round = 0; round < 2; round++) {
        await build.measure(wait(1_000), async (giveWay) => {
          time.tick(30);
          // Two files wait at the same time.
          await Promise.all([giveWay!(signal), giveWay!(signal)]);
          time.tick(12);
        });
      }
      await build.measure(undefined, wait(5));
      assertEquals(build.ms, 89);
    });
  });

  describe("of a preview", () => {
    beforeEach(() => setEnv(PREVIEW_RENDER_STAGES_ENV, "one:trial"));
    afterEach(() => deleteEnv(PREVIEW_RENDER_STAGES_ENV));

    /** The page on a branch whose source has `version`, and then `later`. */
    function onBranch(source: string, version: number | undefined, later = version) {
      return {
        ...PAGE,
        releaseId: undefined,
        environment: "preview",
        preview: { source, version, isCurrent: () => Promise.resolve(later === version) },
      };
    }

    it("keeps each branch and version apart", () => {
      const main = onBranch("preview-main", 1);
      recordCheckedPreviewPage(main, main.path, true);
      assert(startRenderTrial(main));
      const others = [
        onBranch("preview-other", 1),
        onBranch("preview-main", 2),
        onBranch("preview-main", undefined),
        { ...main, path: "/one/pages/other.tsx" },
      ];
      for (const other of others) assertEquals(startRenderTrial(other), undefined);
      assertEquals(logged.map(({ outcome, reason }) => [outcome, reason]), [
        ["not-built", "not-checked"],
        ["not-built", "not-checked"],
        ["not-tried", "no-source-version"],
        ["not-built", "not-checked"],
      ]);
      // The stage of previews says nothing about releases, and the other way round.
      deleteEnv(PREVIEW_RENDER_STAGES_ENV);
      assertEquals(startRenderTrial(main), undefined);
      assert(startRenderTrial(PAGE));
    });

    it("leaves a failed page to the server for ten minutes, on its branch", async () => {
      using time = new FakeTime();
      const main = onBranch("preview-main", 1);
      const edited = onBranch("preview-main", 2);
      const other = onBranch("preview-other", 1);
      for (const page of [main, edited, other]) recordCheckedPreviewPage(page, page.path, true);
      const trial = startRenderTrial(main)!;
      assertEquals(
        await trial.run(
          inWorker(fail(new ProjectRenderError({ name: "Error", message: "broken" }))),
        ),
        undefined,
      );
      trial.renderedHere();
      time.tick(10 * 60_000 - 1);
      for (const page of [main, edited]) assertEquals(startRenderTrial(page), undefined);
      assertEquals(logged.at(-1)?.reason, "failed-lately");
      assert(startRenderTrial(other));
      time.tick(1);
      for (const page of [main, edited]) assert(startRenderTrial(page));
    });

    it("forgets no release because of edits", () => {
      for (let version = 0; version < 300; version++) {
        startRenderTrial(onBranch("preview-main", version));
      }
      assert(startRenderTrial(PAGE));
    });

    it("throws away any result of a source that changed", async () => {
      const page = onBranch("preview-main", 1, 2);
      recordCheckedPreviewPage(page, page.path, true);
      const results = [
        () => "rendered",
        fail(new ProjectRenderError({ name: "Error", message: "half an edit" })),
        fail(redirect("/old")),
      ];
      for (const result of results) {
        const trial = startRenderTrial(page)!;
        assertEquals(await trial.run(inWorker(result)), undefined);
        trial.renderedHere();
        assertEquals(logged.at(-1)?.outcome, "interrupted");
        assertEquals(logged.at(-1)?.reason, "source-changed");
      }
      // None of them keeps the page in the server.
      assert(startRenderTrial(page));
    });

    it("names a source version that could not be read apart from an edit", async () => {
      const page = onBranch("preview-main", 1);
      recordCheckedPreviewPage(page, page.path, true);
      const isCurrent = () => Promise.reject(new Error("gone"));
      const trial = startRenderTrial({ ...page, preview: { ...page.preview, isCurrent } })!;
      assertEquals(await trial.run(inWorker(() => "rendered")), undefined);
      trial.renderedHere();
      assertEquals(logged.at(-1)?.outcome, "interrupted");
      assertEquals(logged.at(-1)?.reason, "source-version-unreadable");
      assert(startRenderTrial(page));
    });

    it("sends nothing of an outdated render whose visitor has left", async () => {
      for (const [later, state] of [[1, "accepted"], [2, "discarded"]] as const) {
        const page = onBranch("preview-main", 1, later);
        recordCheckedPreviewPage(page, page.path, true);
        const visitor = new AbortController();
        let given: TrialRenderOptions | undefined;
        const running = startRenderTrial(page)!.run((options) => {
          given = options;
          return new Promise<never>(() => {});
        }, visitor.signal);
        visitor.abort(new Error("left"));
        await assertRejects(() => running, Error, "left");
        assertEquals(given?.provisional.state, state);
      }
      assertEquals(logged, []);
    });

    it("logs every visit, and those that edits keep from being checked apart", async () => {
      const page = { ...onBranch("preview-main", 1), embedded: true };
      startRenderTrial(page);
      recordEditedPreviewPage(page, page.path);
      for (const _visit of [1, 2]) startRenderTrial(page);
      recordCheckedPreviewPage(page, page.path, true);
      for (const _visit of [1, 2]) await startRenderTrial(page)!.run(inWorker(() => "rendered"));
      const visit = {
        projectId: "one",
        preview: "preview-main",
        page: "pages/index.tsx",
        embedded: true,
      };
      const edited = { ...visit, outcome: "not-built", reason: "edited-before-check" };
      const rendered = { ...visit, outcome: "rendered", pages: { rendered: 1 } };
      assertEquals(logged, [
        { ...visit, outcome: "not-built", reason: "not-checked" },
        edited,
        edited,
        rendered,
        rendered,
      ]);
    });

    it("clears only a release's own pages when a release is cleared", async () => {
      deleteEnv(PROJECT_RENDER_STAGES_ENV);
      const renderer = new Renderer();
      const cleared: string[] = [];
      const note = (what: string) => () => {
        cleared.push(what);
        return Promise.resolve();
      };
      Object.assign(Reflect.get(renderer, "cache"), {
        clearForProject: note("project"),
        clearForContext: note("release"),
      });
      for (const environment of ["production", "preview"]) {
        const ctx = { projectId: "one", environment } as Parameters<Renderer["clearCache"]>[0];
        await renderer.clearCache(ctx);
      }
      assertEquals(cleared, ["release", "project"]);
    });

    it("keeps stored pages of different project environments apart", async () => {
      const suffix = (environment: string, value: string) =>
        runWithProjectEnv(
          { LABEL: value },
          () => environmentCacheSuffix({ projectId: "one", environment }),
        );
      const names = [await suffix("preview", "a"), await suffix("preview", "b")];
      assertEquals(new Set(names).size, 2);
      assert(names.every((name) => name.startsWith(":env-")));
      setEnv(PREVIEW_RENDER_STAGES_ENV, "one:check");
      assertEquals(await suffix("preview", "a"), "");
    });

    it("remembers a failed page of a preview with visitors", async () => {
      const main = onBranch("preview-main", 1);
      recordCheckedPreviewPage(main, main.path, true);
      const trial = startRenderTrial(main)!;
      await trial.run(
        inWorker(fail(new ProjectRenderError({ name: "Error", message: "broken" }))),
      );
      trial.renderedHere();
      for (let branch = 0; branch < 250; branch++) {
        startRenderTrial(onBranch(`preview-${branch}`, 1));
        startRenderTrial(main);
      }
      startRenderTrial(onBranch("preview-main", 2));
      assertEquals(logged.at(-1)?.reason, "failed-lately");
    });

    it("remembers a page that failed again as the last one", async () => {
      using time = new FakeTime();
      const main = onBranch("preview-main", 1);
      const broken = fail(new ProjectRenderError({ name: "Error", message: "broken" }));
      const at = (index: number) => ({ ...main, path: `/one/broken-${index}.tsx` });
      const failAt = async (index: number) => {
        recordCheckedPreviewPage(main, at(index).path, true);
        const trial = startRenderTrial(at(index))!;
        await trial.run(inWorker(broken));
        trial.renderedHere();
      };
      for (const index of [0, 1]) await failAt(index);
      time.tick(10 * 60_000);
      await failAt(0);
      for (let index = 2; index <= 1_000; index++) await failAt(index);
      assertEquals(startRenderTrial(at(0)), undefined);
      assertEquals(logged.at(-1)?.reason, "failed-lately");
    });

    it("remembers a limited number of pages, the last ones", async () => {
      const main = onBranch("preview-main", 1);
      const broken = fail(new ProjectRenderError({ name: "Error", message: "broken" }));
      const at = (kind: string, index: number) => ({ ...main, path: `/one/${kind}-${index}.tsx` });
      for (let index = 0; index <= 1_000; index++) {
        recordEditedPreviewPage(main, at("edited", index).path);
        for (const [kind, result] of [["fine", () => "rendered"], ["broken", broken]] as const) {
          const page = at(kind, index);
          recordCheckedPreviewPage(main, page.path, true);
          const trial = startRenderTrial(page)!;
          await trial.run(inWorker(result));
          trial.renderedHere();
        }
      }
      assertEquals(logged.at(-2)?.pages, { rendered: 1_000 });
      const reasons = [0, 1_000].map((index) => {
        startRenderTrial(at("edited", index));
        return logged.at(-1)?.reason;
      });
      assertEquals(reasons, ["not-checked", "edited-before-check"]);
      assert(startRenderTrial(at("broken", 0)));
      assertEquals(startRenderTrial(at("broken", 1_000)), undefined);
    });

    describe("background checks", () => {
      /** The versions that the source has now, one for each person who reads it. */
      let current: number[] = [];
      let read: (version: number) => Promise<boolean>;
      let events: string[] = [];
      let checks: PreviewPageChecks;

      beforeEach(() => {
        current = [1];
        read = (version) => Promise.resolve(current.includes(version));
        events = [];
        checks = new PreviewPageChecks(
          new ReleaseCheckQueue({
            timeoutMs: 60_000,
            lateMs: 60_000,
            maxPending: 20,
            maxRunning: 1,
          }),
        );
      });

      /** Visit a page whose check ends with `ended`. */
      function visit(version: number, path = "index", ended: Promise<unknown> = Promise.resolve()) {
        checks.add({ projectId: "one", source: "preview-main", version, path }, {
          isCurrent: () => read(version),
          run: () => {
            events.push(`run ${path} ${version}`);
            return ended;
          },
          onChecked: () => {
            events.push(`checked ${path} ${version}`);
            return true;
          },
          onEdited: () => events.push(`edited ${path}`),
          onError: () => events.push(`error ${path}`),
          onLate: () => events.push("late"),
        });
      }

      /** Let time pass and everything that it starts go on. */
      async function pass(time: FakeTime, ms: number) {
        await time.tickAsync(ms);
        for (let turn = 0; turn < 20; turn++) await time.runMicrotasks();
      }

      it("start once the preview was not edited for five seconds", async () => {
        using time = new FakeTime();
        visit(1);
        await pass(time, 4_000);
        current = [2];
        visit(2);
        visit(2);
        await pass(time, 4_999);
        assertEquals(events, ["edited index"]);
        await pass(time, 1);
        assertEquals(events, ["edited index", "run index 2", "checked index 2"]);
        // An edit without a visit after it.
        visit(2, "other");
        current = [3];
        await pass(time, 5_000);
        assertEquals(events.slice(3), ["edited other"]);
      });

      it("count an edit while they wait for their turn or run", async () => {
        using time = new FakeTime();
        const slow = Promise.withResolvers<void>();
        visit(1, "slow", slow.promise);
        visit(1);
        await pass(time, 5_000);
        assertEquals(events, ["run slow 1"]);
        current = [2];
        visit(2);
        await pass(time, 0);
        assertEquals(events, ["run slow 1", "edited index"]);
        slow.resolve();
        await pass(time, 5_000);
        assertEquals(events.slice(2), ["edited slow", "run index 2", "checked index 2"]);
      });

      it("take no edit from people who read one source under their own versions", async () => {
        using time = new FakeTime();
        current = [1, 2, 3];
        // The adapter tells each visitor their own version.
        const visitor = new AsyncLocalStorage<number>();
        read = (version) => Promise.resolve(visitor.getStore() === version);
        for (let second = 0; second < 5; second++) {
          for (const version of current) visitor.run(version, visit, version);
          await pass(time, 1_000);
        }
        assertEquals(events.toSorted(), [
          "checked index 1",
          "checked index 2",
          "checked index 3",
          "run index 1",
          "run index 2",
          "run index 3",
        ]);
      });

      it("start again when the version could not be read", async () => {
        using time = new FakeTime();
        const failures = [
          () => Promise.reject(new Error("gone")),
          () => new Promise<never>(() => {}),
        ];
        for (const failure of failures) {
          // Before its turn, and after the page was checked.
          for (const failsAfter of [0, 1]) {
            events = [];
            let reads = 0;
            const path = `page-${failures.indexOf(failure)}-${failsAfter}`;
            read = () => reads++ === failsAfter ? failure() : Promise.resolve(true);
            for (const _visit of [1, 2]) {
              visit(1, path);
              await pass(time, 5_000);
              await pass(time, 1_000);
            }
            assertEquals(events.at(-1), `checked ${path} 1`);
            assertEquals(events.filter((event) => !event.startsWith("run")).length, 1);
          }
        }
      });

      it("ask once at a time whether an edit came, however many visits wait for it", async () => {
        using time = new FakeTime();
        for (let index = 0; index < 200; index++) visit(1, `page-${index}`);
        let reads = 0;
        read = () => {
          reads++;
          return new Promise(() => {});
        };
        // There is no room for another check.
        for (const _visit of [1, 2, 3]) visit(2, "page-0");
        await pass(time, 0);
        assertEquals(reads, 1);
        await pass(time, 1_000);
        visit(2, "page-0");
        await pass(time, 0);
        assertEquals(reads, 2);
      });

      it("keep one timer for each page", async () => {
        using time = new FakeTime();
        using timers = spy(globalThis, "setTimeout");
        using ended = spy(globalThis, "clearTimeout");
        for (let version = 1; version <= 50; version++) {
          current = [version];
          visit(version);
          await pass(time, 0);
        }
        assertEquals(timers.calls.length - ended.calls.length, 1);
      });
    });
  });

  it("tries only a page of a production release whose check found it ready", () => {
    assert(startRenderTrial(PAGE));
    assertEquals(startRenderTrial({ ...PAGE, path: "/one/pages/other.tsx" }), undefined);
    assertEquals(startRenderTrial({ ...PAGE, environment: "preview" }), undefined);
    assertEquals(startRenderTrial({ ...PAGE, releaseId: undefined }), undefined);
    assertEquals(startRenderTrial({ ...PAGE, releaseId: "release-2" }), undefined);
    logged.length = 0;
    recordReadyPages({ ...RELEASE, projectId: "two" }, [PAGE.path]);
    assertEquals(startRenderTrial({ ...PAGE, projectId: "two" }), undefined);
    deleteEnv(PROJECT_RENDER_STAGES_ENV);
    assertEquals(startRenderTrial(PAGE), undefined);
  });

  it("counts a page as not built until its release is checked", () => {
    __resetRenderTrialsForTests();
    for (const _visit of [1, 2]) assertEquals(startRenderTrial(PAGE), undefined);
    assertEquals(logged.splice(0), [{
      ...RELEASE,
      page: PAGE.page,
      outcome: "not-built",
      reason: "not-checked",
    }]);
    recordReadyPages(RELEASE, [PAGE.path]);
    assertEquals(startRenderTrial(PAGE)?.isUnlikely, false);
  });

  it("tries no page on a server that starts no processes, and says so once per page", async () => {
    for (
      const [name, value] of [
        ["WORKER_ISOLATION_ENABLED", undefined],
        ["WORKER_ISOLATION_PROCESS", undefined],
        ["WORKER_ISOLATION_PROCESS_LAUNCHER", undefined],
        ["WORKER_ISOLATION_PROCESS_LAUNCHER", "/no/such/launcher"],
      ] as const
    ) {
      __resetRenderTrialsForTests();
      recordReadyPages(RELEASE, [PAGE.path]);
      const before = Deno.env.get(name)!;
      if (value) Deno.env.set(name, value);
      else Deno.env.delete(name);
      await __resetPoolForTests();
      for (const _visit of [1, 2]) assertEquals(startRenderTrial(PAGE), undefined);
      const reason = `no-process (${name})`;
      assertEquals(logged.splice(0), [{
        ...RELEASE,
        page: PAGE.page,
        outcome: "not-tried",
        reason,
      }]);
      Deno.env.set(name, before);
      await __resetPoolForTests();
      assert(startRenderTrial(PAGE));
    }
  });

  describe("a page without a finished build", () => {
    const load = { visitors: false, heap: 10, cpu: 0.1 };
    let time: FakeTime;

    beforeEach(() => {
      time = new FakeTime();
      Object.assign(load, { visitors: false, heap: 10, cpu: 0.1 });
      __setServerLoadForTests({
        hasVisitors: () => load.visitors,
        heapUsedPercent: () => load.heap,
        cpuShare: () => Promise.resolve(load.cpu),
      });
    });

    afterEach(() => {
      time.restore();
      __setServerLoadForTests(undefined);
    });

    const outcomes = () => logged.splice(0).map(({ outcome, reason }) => `${outcome} ${reason}`);

    async function visit(
      build: (giveWay: GiveWay) => Promise<unknown>,
      page = PAGE,
      notBuilt = new ModuleNotBuiltError(),
    ) {
      const trial = startRenderTrial(page)!;
      const before = logged.length;
      assertEquals(await trial.run(() => Promise.reject(notBuilt), undefined, build), undefined);
      assertEquals(logged.length, before);
      trial.renderedHere();
      trial.renderedHere();
    }

    it("is built once an hour after this process rendered it", async () => {
      let builds = 0;
      const build = () => Promise.resolve(++builds);
      await visit(build);
      assertEquals([outcomes(), builds], [["not-built build-follows"], 0]);
      await __spareBuildForTests();
      assertEquals(builds, 1);
      await time.tickAsync(59 * 60_000);
      await visit(build);
      await __spareBuildForTests();
      assertEquals([outcomes(), builds], [["not-built built-lately"], 1]);
      await time.tickAsync(60_000);
      await visit(build);
      await __spareBuildForTests();
      assertEquals([outcomes(), builds], [["not-built build-follows"], 2]);
      // It says nothing about the project's worker.
      assertEquals(recentRenderTrialFailure(PAGE.projectSlug, 60_000), undefined);
    });

    it("is not built again right after a failure, and other pages go on", async () => {
      const other = { ...PAGE, path: "/one/pages/other.tsx" };
      recordReadyPages(RELEASE, [PAGE.path, other.path]);
      const failing = () => Promise.reject(new ProjectBuildLimitError("too long"));
      await visit(failing);
      await __spareBuildForTests();
      assertEquals(outcomes(), ["not-built build-follows", "build-failed service-overloaded"]);
      await visit(failing);
      assertEquals(outcomes(), ["not-built built-lately"]);
      await visit(() => Promise.resolve(), other);
      assertEquals(outcomes(), ["not-built build-follows"]);
      await __spareBuildForTests();
    });

    it("is built only while no other build runs", async () => {
      const other = { ...PAGE, path: "/one/pages/other.tsx" };
      recordReadyPages(RELEASE, [PAGE.path, other.path]);
      const first = Promise.withResolvers<void>();
      await visit(() => first.promise);
      await visit(() => Promise.reject(new Error("must not run")), other);
      assertEquals(outcomes(), ["not-built build-follows", "not-built other-build"]);
      first.resolve();
      await __spareBuildForTests();
      await visit(() => Promise.resolve(), other);
      await __spareBuildForTests();
      assertEquals(outcomes(), ["not-built build-follows"]);
    });

    it("takes turns with work that has to be done, which waits for room", async () => {
      const events: string[] = [];
      const first = Promise.withResolvers<void>();
      const { signal } = new AbortController();
      await visit(() => first.promise);
      const work = (name: string) =>
        runInSpareTime(() => Promise.resolve(events.push(name)), signal, (wait) => {
          events.push("waits");
          return wait;
        });
      const both = Promise.all([work("one"), work("two")]);
      await time.tickAsync(1_000);
      assertEquals(events, ["waits", "waits"]);
      load.cpu = 0.9;
      first.resolve();
      // Longer than a spare build waits before it is given up.
      await time.tickAsync(60_000);
      assertEquals(events, ["waits", "waits"]);
      load.cpu = 0.1;
      await time.tickAsync(40_000);
      await both;
      assertEquals(events.slice(2).toSorted(), ["one", "two"]);
      logged.length = 0;
    });

    it("gets a turn between two parts of work that has to be done", async () => {
      const events: string[] = [];
      const first = Promise.withResolvers<void>();
      const { signal } = new AbortController();
      const parts = (async () => {
        await runInSpareTime(() => first.promise, signal);
        await runInSpareTime(() => Promise.resolve(events.push("second part")), signal);
      })();
      await time.tickAsync(1_000);
      await visit(() => Promise.resolve(events.push("build")));
      assertEquals(outcomes(), ["not-built build-follows"]);
      await time.tickAsync(5_000);
      assertEquals(events, []);
      first.resolve();
      await time.tickAsync(3_000);
      await parts;
      assertEquals(events, ["build", "second part"]);
    });

    it("passes the turn on when what waited for it has no more time", async () => {
      const first = Promise.withResolvers<void>();
      const { signal } = new AbortController();
      const running = runInSpareTime(() => first.promise, signal);
      const cancel = new AbortController();
      const never = () => Promise.reject(new Error("must not run"));
      const ended = runInSpareTime(never, cancel.signal).catch((error) => error.name);
      const last = runInSpareTime(() => Promise.resolve("last"), signal);
      await time.tickAsync(1_000);
      cancel.abort(new DOMException("over", "TimeoutError"));
      assertEquals(await ended, "TimeoutError");
      first.resolve();
      await time.tickAsync(1_000);
      await running;
      assertEquals(await last, "last");
    });

    it("starts work that has to be done again when visitors took its time", async () => {
      let starts = 0;
      const done = runInSpareTime(async (giveWay) => {
        if (++starts > 1) return "done";
        load.visitors = true;
        const waited = giveWay(new AbortController().signal);
        await time.tickAsync(61_000);
        load.visitors = false;
        await time.tickAsync(100);
        await waited;
        throw new ProjectBuildLimitError("too long");
      }, new AbortController().signal);
      await time.tickAsync(100_000);
      assertEquals([await done, starts], ["done", 2]);
    });

    it("ends work that has to be done when its release has no more time", async () => {
      load.visitors = true;
      const cancel = new AbortController();
      const ended = runInSpareTime(() => Promise.reject(new Error("must not run")), cancel.signal)
        .catch((error) => error.name);
      await time.tickAsync(60_000);
      cancel.abort(new DOMException("over", "TimeoutError"));
      assertEquals(await ended, "TimeoutError");
      load.visitors = false;
      // The place is free again.
      assertEquals(await runInSpareTime(() => Promise.resolve(1), new AbortController().signal), 1);
    });

    it("is not built without room for it, and gets another chance", async () => {
      const refused = () => Promise.reject(new Error("must not run"));
      for (
        const [shortage, reason] of [
          [{ cpu: 0.5 }, "busy"],
          [{ heap: 65 }, "memory"],
          [{ heap: NaN }, "memory"],
        ] as const
      ) {
        Object.assign(load, { heap: 10, cpu: 0.1 }, shortage);
        await visit(refused);
        await __spareBuildForTests();
        assertEquals(outcomes(), ["not-built build-follows", `build-skipped ${reason}`]);
      }
      Object.assign(load, { heap: 10, cpu: 0.1, visitors: true });
      await visit(refused);
      await time.tickAsync(29_000);
      assertEquals(outcomes(), ["not-built build-follows"]);
      await time.tickAsync(1_100);
      await __spareBuildForTests();
      assertEquals(outcomes(), ["build-skipped busy"]);
    });

    it("does not keep later builds waiting when it hangs", async () => {
      const other = { ...PAGE, path: "/one/pages/other.tsx" };
      recordReadyPages(RELEASE, [PAGE.path, other.path]);
      const late = Promise.withResolvers<void>();
      const began = Promise.withResolvers<void>();
      await visit(() => {
        began.resolve();
        return late.promise;
      });
      await began.promise;
      await time.tickAsync(90_000);
      await __spareBuildForTests();
      assertEquals(outcomes(), ["not-built build-follows", "build-failed timeout"]);
      await visit(() => Promise.resolve(), other);
      late.reject(new Error("too late"));
      await __spareBuildForTests();
      assertEquals(outcomes(), ["not-built build-follows"]);
    });

    it("does not start when a visitor or a memory shortage comes at the last moment", async () => {
      const comes = async (change: Partial<typeof load>) => {
        __setServerLoadForTests({
          hasVisitors: () => load.visitors,
          heapUsedPercent: () => load.heap,
          cpuShare: () => Promise.resolve(Object.assign(load, change).cpu),
        });
        await visit(() => Promise.reject(new Error("must not run")));
        await time.tickAsync(30_000);
        await time.tickAsync(100);
        await __spareBuildForTests();
        return outcomes();
      };
      assertEquals(await comes({ visitors: true }), [
        "not-built build-follows",
        "build-skipped busy",
      ]);
      load.visitors = false;
      assertEquals(await comes({ heap: 90 }), ["not-built build-follows", "build-skipped memory"]);
    });

    it("lets visitors go first, before the build and between its files", async () => {
      // One tick runs only the timers that are already set.
      const pass = async () => {
        for (let tick = 0; tick < 5; tick++) await time.tickAsync(50);
      };
      load.visitors = true;
      const steps: string[] = [];
      const cancel = new AbortController();
      await visit(async (giveWay) => {
        steps.push("began");
        load.visitors = true;
        await giveWay(cancel.signal);
        steps.push("went on");
        load.visitors = true;
        await giveWay(cancel.signal);
      });
      await pass();
      assertEquals(steps, []);
      load.visitors = false;
      await pass();
      assertEquals(steps, ["began"]);
      load.visitors = false;
      await pass();
      assertEquals(steps, ["began", "went on"]);
      // The time limit of the build ends the wait too.
      cancel.abort(new ProjectBuildLimitError("too long"));
      await __spareBuildForTests();
      assertEquals(outcomes().at(-1), "build-skipped gave-way");
    });

    it("is expected from the worker again once that answered without a document", async () => {
      for (const answer of [redirect("/there"), notFound()]) {
        __resetRenderTrialsForTests();
        recordReadyPages(RELEASE, [PAGE.path]);
        await visit(() => Promise.resolve(), PAGE, new ModuleNotBuiltError(false));
        const trial = startRenderTrial(PAGE)!;
        assertEquals(trial.isUnlikely, true);
        await assertRejects(() => trial.run(inWorker(fail(answer))));
        assertEquals(startRenderTrial(PAGE)?.isUnlikely, false);
      }
    });

    it("is built again sooner when visitors took the time of the last build", async () => {
      const crowded = async (giveWay: GiveWay) => {
        load.visitors = true;
        await giveWay(AbortSignal.timeout(3_600_000));
      };
      await visit(crowded);
      for (let second = 0; second < 92; second++) await time.tickAsync(1_000);
      await __spareBuildForTests();
      load.visitors = false;
      assertEquals(outcomes(), ["not-built build-follows", "build-skipped gave-way"]);
      await time.tickAsync(9 * 60_000);
      await visit(() => Promise.resolve());
      assertEquals(outcomes(), ["not-built built-lately"]);
      await time.tickAsync(60_000);
      await visit(() => Promise.resolve());
      await __spareBuildForTests();
      assertEquals(outcomes(), ["not-built build-follows"]);
    });

    it("is logged once for the same reason, and expected here until it has a build", async () => {
      assertEquals(startRenderTrial(PAGE)?.isUnlikely, false);
      await visit(() => Promise.reject(new Error("broken")));
      await __spareBuildForTests();
      outcomes();
      for (const _visit of [1, 2, 3]) await visit(() => Promise.resolve());
      assertEquals(outcomes(), ["not-built built-lately"]);
      assertEquals(startRenderTrial(PAGE)?.isUnlikely, true);
      await time.tickAsync(3_600_000);
      await visit(() => Promise.resolve());
      assertEquals(startRenderTrial(PAGE)?.isUnlikely, true);
      await __spareBuildForTests();
      assertEquals(startRenderTrial(PAGE)?.isUnlikely, false);
    });

    it("is not built when the build could not be used", async () => {
      await visit(
        () => Promise.reject(new Error("must not run")),
        PAGE,
        new ModuleNotBuiltError(false),
      );
      await __spareBuildForTests();
      assertEquals(outcomes(), ["not-built not-keepable"]);
    });
  });

  it("answers with the worker's result and logs the page once", async () => {
    let render: ProvisionalRender | undefined;
    for (const _visit of [1, 2]) {
      const trial = startRenderTrial(PAGE)!;
      const result = await trial.run((options) => {
        render = options.provisional;
        return Promise.resolve("document");
      });
      trial.renderedHere();
      assertEquals(result, { value: "document" });
      assertEquals(render?.state, "accepted");
    }
    const pages = { rendered: 1, ready: 1 };
    assertEquals(logged, [{ ...RELEASE, page: PAGE.page, outcome: "rendered", pages }]);
  });

  it("keeps a page here for the release once its code failed", async () => {
    const secret = "text of the page";
    const failure = new ProjectRenderError({ name: "Error", message: secret });
    assertEquals(await tryWith(failure, true), {
      outcome: "failed",
      reason: "page-error",
      again: false,
    });
    assertEquals(JSON.stringify(logged).includes(secret), false);
    recordReadyPages(RELEASE, [PAGE.path]);
    assertEquals(startRenderTrial(PAGE), undefined);
    recordReadyPages({ ...RELEASE, releaseId: "release-2" }, [PAGE.path]);
    assert(startRenderTrial({ ...PAGE, releaseId: "release-2" }));
  });

  it("tells limits before the page's code from those in it", async () => {
    const full = new WorkerPoolLimitError("project_queue_full", "full");
    assertEquals(await tryWith(full, false), {
      outcome: "not-started",
      reason: "service-overloaded (project_queue_full)",
      again: true,
    });
    assertEquals(await tryWith(SERVICE_OVERLOADED.create({ detail: "retiring" }), false), {
      outcome: "not-started",
      reason: "service-overloaded",
      again: true,
    });
    assertEquals(recentRenderTrialFailure("one-slug", 1_000), "waiting");
    assertEquals(await tryWith(new ProjectBuildLimitError("busy"), false), {
      outcome: "not-started",
      reason: "service-overloaded",
      again: true,
    });
    assertEquals(await tryWith(new WorkerPoolLimitError("wall_time_budget", "other"), true), {
      outcome: "interrupted",
      reason: "project-worker-restarted (wall_time_budget)",
      again: true,
    });
    assertEquals(await tryWith(new WorkerPoolLimitError("pool_capacity", "gave way"), true), {
      outcome: "interrupted",
      reason: "service-overloaded (pool_capacity)",
      again: true,
    });
    // The same before its code ran, but not when no worker had the page.
    const early = startRenderTrial(PAGE)!;
    const cost = new WorkerPoolLimitError("pool_capacity", "gave way");
    assertEquals(await early.run(inWorker(fail(cost), false)), undefined);
    early.renderedHere();
    assertEquals(logged.at(-1)!.outcome, "interrupted");
    const refused = startRenderTrial(PAGE)!;
    assertEquals(await refused.run(() => Promise.reject(cost)), undefined);
    refused.renderedHere();
    assertEquals(logged.at(-1)!.outcome, "not-started");
    // The page itself could be the reason for these.
    for (const limit of ["memory_budget", "cpu_budget"] as const) {
      assertEquals(await tryWith(new WorkerPoolLimitError(limit, "over"), true), {
        outcome: "failed",
        reason: `project-worker-restarted (${limit})`,
        again: false,
      });
      __resetRenderTrialsForTests();
      recordReadyPages(RELEASE, [PAGE.path]);
    }
    // A page that needs a second request had its code run by then.
    for (const reason of ["project_queue_full", "project_thread_limit"] as const) {
      assertEquals(await tryWith(new WorkerPoolLimitError(reason, "full"), true), {
        outcome: "interrupted",
        reason: `service-overloaded (${reason})`,
        again: true,
      });
    }
    assertEquals(recentRenderTrialFailure("one-slug", 1_000), "page-code");
    assertEquals(recentRenderTrialFailure("other", 1_000), undefined);
  });

  it("does not try a release again at once after its worker did not start", async () => {
    const errors = [
      { error: new TimeoutError("render", 1), reason: "timeout" },
      { error: TIMEOUT_ERROR.create({ detail: "worker" }), reason: "timeout-error" },
      { error: new Error("exited"), reason: "error" },
      {
        error: new WorkerPoolLimitError("wall_time_budget", "too long", "overran"),
        reason: "project-execution-limit-exceeded (wall_time_budget)",
      },
      {
        error: new WorkerPoolLimitError("cpu_budget", "too much"),
        reason: "project-worker-restarted (cpu_budget)",
      },
      {
        error: new WorkerPoolLimitError("memory_budget", "too much"),
        reason: "project-worker-restarted (memory_budget)",
      },
    ];
    using time = new FakeTime();
    for (const { error, reason } of errors) {
      assertEquals(await tryWith(error, false), { outcome: "not-started", reason, again: false });
      time.tick(30_000);
      assert(startRenderTrial(PAGE));
    }
  });

  it("renders a page here while its worker starts, and pauses when it can't", async () => {
    using time = new FakeTime();
    const starting = async (started: Promise<boolean>) => {
      const trial = startRenderTrial(PAGE)!;
      const error = new WorkerStartingError(started);
      assertEquals(await trial.run(() => Promise.reject(error)), undefined);
      await time.tickAsync(0);
      trial.renderedHere();
      return logged.splice(0).map(({ outcome, reason }) => [outcome, reason]);
    };
    assertEquals(await starting(Promise.resolve(true)), [["not-started", "starting"]]);
    // It says nothing about the project's worker.
    assertEquals(recentRenderTrialFailure(PAGE.projectSlug, 60_000), undefined);
    assertEquals(await starting(Promise.resolve(false)), [
      ["not-started", "start-failed"],
      ["not-started", "starting"],
    ]);
    assertEquals(startRenderTrial(PAGE), undefined);
    await time.tickAsync(30_000);
    assert(startRenderTrial(PAGE));
  });

  it("keeps no files of a visit until the worker has started", async () => {
    const files: (number | undefined)[] = [];
    __setRenderTrialSinkForTests(() => {
      files.push(getCurrentRequestContext()?.fileCache?.size);
    });
    const started = Promise.withResolvers<boolean>();
    await runWithRequestContext({ projectSlug: "one", token: "token" }, async () => {
      getCurrentRequestContext()?.fileCache?.set("a", "text");
      await startRenderTrial(PAGE)!.run(() =>
        Promise.reject(new WorkerStartingError(started.promise))
      );
    });
    started.resolve(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(files, [0]);
  });

  it("keeps a page here that the worker does not support", async () => {
    assertEquals(await tryWith(isolatedRenderUnsupported("something"), true), {
      outcome: "failed",
      reason: "project-execution-unavailable",
      again: false,
    });
  });

  it("renders a page here when a check refuses to start its worker", async () => {
    const refused = SECURITY_VIOLATION.create({ detail: "worker" });
    const trial = startRenderTrial(PAGE)!;
    assertEquals(await trial.run(fail(refused)), undefined);
    trial.renderedHere();
    assertEquals([logged[0]?.outcome, logged[0]?.reason], ["start-refused", "security-violation"]);
    assertEquals(startRenderTrial(PAGE), undefined);
  });

  it("takes a refusal for the page's once a worker had the page, whatever the worker reports", async () => {
    const refused = SECURITY_VIOLATION.create({ detail: "page" });
    const trial = startRenderTrial(PAGE)!;
    assertEquals(await assertRejects(() => trial.run(inWorker(fail(refused), false))), refused);
    assertEquals(logged, []);
  });

  it("passes on what the page or a security check decided", async () => {
    const redirected = new Error("redirect", { cause: redirect("/elsewhere") });
    for (const answer of [redirected, PERMISSION_DENIED.create({ detail: "no" })]) {
      const trial = startRenderTrial(PAGE)!;
      let render: ProvisionalRender | undefined;
      const error = await assertRejects(() =>
        trial.run((options) => {
          render = options.provisional;
          return inWorker(fail(answer))(options);
        })
      );
      assertEquals(error, answer);
      assertEquals(render?.state, "accepted");
      trial.renderedHere(error);
    }
    assertEquals(logged, []);
    assert(startRenderTrial(PAGE));
  });

  it("throws a result away whose render sent something, whatever it answered", async () => {
    for (const end of [() => "document", fail(redirect("/elsewhere"))]) {
      __resetRenderTrialsForTests();
      recordReadyPages(RELEASE, [PAGE.path]);
      const trial = startRenderTrial(PAGE)!;
      const gate = createGate();
      const result = await trial.run((options) => {
        const ended = inWorker(end, true, gate)(options);
        assertEquals(gate.admitsRequest("POST", options.provisional.mark), false);
        return ended;
      });
      trial.renderedHere();
      assertEquals(result, undefined);
      assertEquals(logged.at(-1), {
        ...RELEASE,
        page: PAGE.page,
        outcome: "failed",
        reason: "sends-while-rendering",
      });
      assertEquals(startRenderTrial(PAGE), undefined);
    }
  });

  it("tries a page again that only shared its worker with one that sends", async () => {
    const trial = startRenderTrial(PAGE)!;
    const gate = createGate();
    const other = new ProvisionalRender();
    gate.add(other, () => true);
    await trial.run((options) => {
      gate.add(options.provisional, () => true);
      gate.admitsRequest("POST", other.mark);
      return Promise.reject(new Error("ended", { cause: options.provisional.signal.reason }));
    });
    trial.renderedHere();
    assertEquals([logged[0]?.outcome, logged[0]?.reason], ["interrupted", "other-page-sends"]);
    assert(startRenderTrial(PAGE));
  });

  it("ends a try that hangs, and leaves time to render here", async () => {
    setEnv(RENDER_TRIAL_TIMEOUT_ENV, "500");
    const trial = startRenderTrial(PAGE)!;
    let options: TrialRenderOptions | undefined;
    const never = (given: TrialRenderOptions) => {
      options = given;
      createGate().add(given.provisional, () => true);
      return new Promise<never>(() => {});
    };
    assertEquals(await trial.run(never), undefined);
    trial.renderedHere();
    assertEquals(options?.timeoutMs, 500);
    assertEquals(options?.abortSignal.aborted, true);
    assertEquals(options?.provisional.state, "discarded");
    assertEquals([logged[0]?.outcome, logged[0]?.reason], ["failed", "timeout"]);
  });

  it("starts nothing when no time is left", async () => {
    const trial = startRenderTrial({ ...PAGE, startedAt: performance.now() - 9_900 })!;
    const render = () => Promise.reject(new Error("must not run"));
    assertEquals(await trial.run(render), undefined);
    trial.renderedHere();
    assertEquals([logged[0]?.outcome, logged[0]?.reason], ["not-started", "no-time-left"]);
    assert(startRenderTrial(PAGE));
  });

  it("does not blame the page or its worker when the visitor leaves", async () => {
    const trial = startRenderTrial(PAGE)!;
    const visitor = new AbortController();
    let render: ProvisionalRender | undefined;
    const running = trial.run((options) => {
      render = options.provisional;
      return new Promise<never>(() => {});
    }, visitor.signal);
    visitor.abort(new Error("left"));
    await assertRejects(() => running, Error, "left");
    assertEquals(render?.state, "accepted");
    trial.renderedHere();
    assertEquals(logged, []);
    assert(startRenderTrial(PAGE));
  });

  it("tells a page that fails here too from one that only fails in the worker", async () => {
    const trial = startRenderTrial(PAGE)!;
    await trial.run(inWorker(fail(new Error("broken"))));
    trial.renderedHere(new Error("broken"));
    assertEquals([logged[0]?.outcome, logged[0]?.reason], ["failed-in-both", "error"]);
  });

  it("reads the time limit and stays in its bounds", () => {
    const values = [undefined, "", "soon", "1", "2500.9", "60000", "-1"];
    assertEquals(values.map(parseRenderTrialTimeout), [
      3_000,
      3_000,
      3_000,
      500,
      2_500,
      10_000,
      500,
    ]);
  });

  it("tells an opened circuit whose project has pages that fail in its worker", async () => {
    const entries: LogEntry[] = [];
    const unsubscribe = __subscribeLogRecordEmitter((entry) => entries.push(entry));
    const manager = new ProjectIsolationManager({ circuitBreakerThreshold: 1 });
    try {
      await startRenderTrial({ ...PAGE, projectSlug: "tried" })?.run(() =>
        Promise.reject(new Error("failed"))
      );
      for (const slug of ["tried", "other"]) {
        manager.startRequest(slug);
        manager.completeRequest(slug, true);
      }
      assertEquals(
        entries.filter(({ message }) => message.includes("render trial"))
          .map(({ project_slug, context }) => [project_slug, context]),
        [["tried", { phase: "waiting" }]],
      );
    } finally {
      manager.shutdown();
      unsubscribe();
    }
  });
});
