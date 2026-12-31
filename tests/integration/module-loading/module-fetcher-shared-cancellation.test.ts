import "#veryfront/schemas/_test-setup.ts";
/**
 * Cancelling one render must not end a shared module resolution that other
 * renders still wait on. These resolutions run to completion, so they write
 * compiled modules to a temporary cache directory.
 */

import { stub } from "#std/testing/mock";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, remove } from "#veryfront/testing/deno-compat.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { __injectCachesForTests } from "#veryfront/transforms/esm/transform-cache.ts";
import { clearModulePathCache } from "#veryfront/transforms/mdx/esm-module-loader/cache/index.ts";
import {
  createModuleFetcherContext,
  fetchAndCacheModule,
} from "#veryfront/transforms/mdx/esm-module-loader/module-fetcher/index.ts";
import { normalizePath } from "#veryfront/transforms/mdx/esm-module-loader/module-fetcher/module-cache.ts";
import {
  getSharedModuleFetchKey,
  resetSharedModuleFetches,
} from "#veryfront/transforms/mdx/esm-module-loader/module-fetcher/shared-module-fetches.ts";
import { rendererLogger } from "#veryfront/utils";
import { Singleflight } from "#veryfront/utils/singleflight.ts";

/** How long a caller may take to give up after its abort. */
const PROMPT_MS = 1_000;
/** How long a test step may wait for the module work it set up. */
const STEP_MS = 30_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Settle `promise` or report that it is still running after `ms`. */
async function settleWithin<T>(
  promise: Promise<T>,
  ms: number,
): Promise<PromiseSettledResult<T> | "still-running"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<"still-running">((resolve) => {
    timer = setTimeout(() => resolve("still-running"), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        (value): PromiseSettledResult<T> => ({ status: "fulfilled", value }),
        (reason): PromiseSettledResult<T> => ({ status: "rejected", reason }),
      ),
      pending,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wait for a step of the scenario. A step that never happens fails the test
 * with its name instead of leaving the test pending.
 */
async function step(promise: Promise<void>, name: string): Promise<void> {
  const outcome = await settleWithin(promise, STEP_MS);
  assert(outcome !== "still-running", `test step did not happen: ${name}`);
}

/**
 * A project whose entry source read blocks until the test releases it, like a
 * slow remote project source. The entry imports `a`.
 */
function createSlowProject() {
  const sourceByPath = new Map<string, string>([
    ["page.ts", `import { a } from "./a.js"; export const page = [a];`],
    ["a.ts", `export const a = "a";`],
  ]);
  const reads: string[] = [];
  const entryReadStarted = Promise.withResolvers<void>();
  const releaseEntryRead = Promise.withResolvers<void>();

  const adapter = createMockAdapter();
  for (const [path, source] of sourceByPath) adapter.fs.files.set(path, source);
  adapter.fs.resolveFile = (path: string) =>
    Promise.resolve(sourceByPath.has(`${path}.ts`) ? `${path}.ts` : null);
  const readExact = adapter.fs.readFileBytesWithinLimit!.bind(adapter.fs);
  adapter.fs.readFileBytesWithinLimit = async (path: string, byteLimit: number) => {
    reads.push(path);
    if (path === "page.ts") {
      entryReadStarted.resolve();
      await releaseEntryRead.promise;
    }
    return await readExact(path, byteLimit);
  };

  return {
    adapter,
    reads,
    entryReadStarted: entryReadStarted.promise,
    releaseEntryRead: () => releaseEntryRead.resolve(),
  };
}

describe("module fetcher shared resolution cancellation", () => {
  const tempDirs: string[] = [];
  const releases: Array<() => void> = [];

  async function newDirs(prefix: string) {
    const esmCacheDir = await makeTempDir({ prefix: `${prefix}-cache-` });
    tempDirs.push(esmCacheDir);
    const projectDir = await makeTempDir({ prefix: `${prefix}-proj-` });
    tempDirs.push(projectDir);
    return { esmCacheDir, projectDir };
  }

  beforeEach(() => {
    clearModulePathCache();
    __injectCachesForTests(null);
  });

  afterEach(async () => {
    for (const release of releases.splice(0)) release();
    // Let detached work reach its next cancellation point before cleanup.
    await delay(50);
    resetSharedModuleFetches();
    clearModulePathCache();
    for (const dir of tempDirs.splice(0)) await remove(dir, { recursive: true });
  });

  // Transforming a module starts esbuild's child process; stop it so the
  // handle does not leak into a later suite.
  afterAll(async () => {
    const { stop } = await import("veryfront/extensions/bundler");
    await stop();
  });

  it("detaches an aborted render from a shared fetch that another render still needs", async () => {
    const project = createSlowProject();
    releases.push(project.releaseEntryRead);
    const dirs = await newDirs("vf-cancel-shared");
    const render = (signal?: AbortSignal) =>
      createModuleFetcherContext(dirs.esmCacheDir, project.adapter, dirs.projectDir, "p-shared", {
        contentSourceId: "release-1",
        strictMissingModules: false,
        logger: rendererLogger,
        ...(signal ? { signal } : {}),
      });
    const controller = new AbortController();

    const modulePath = "/_vf_modules/page.js";
    const leader = render(controller.signal);
    const leaderFetch = fetchAndCacheModule(modulePath, leader);
    await step(project.entryReadStarted, "the leader reads the entry source");

    const entryKey = await getSharedModuleFetchKey(leader, normalizePath(modulePath));
    const followerJoined = Promise.withResolvers<void>();
    const doFlight = Singleflight.prototype.do;
    using _observeJoin = stub(Singleflight.prototype, "do", function (key, operation, options) {
      const joiningEntry = key === entryKey && this.has(key);
      const result = doFlight.call(this, key, operation, options);
      // Singleflight registers the waiter synchronously before returning its promise.
      if (joiningEntry) followerJoined.resolve();
      return result;
    });
    const followerFetch = fetchAndCacheModule(modulePath, render());
    await step(followerJoined.promise, "the follower joins the shared entry resolution");

    controller.abort(new Error("leader cancelled"));
    const leaderOutcome = await settleWithin(leaderFetch, PROMPT_MS);
    assert(leaderOutcome !== "still-running", "the aborted render must detach promptly");
    assertEquals(leaderOutcome.status, "rejected");

    project.releaseEntryRead();
    const followerOutcome = await settleWithin(followerFetch, STEP_MS);
    assert(followerOutcome !== "still-running");
    assertEquals(followerOutcome.status, "fulfilled");
    assert(followerOutcome.status === "fulfilled" && typeof followerOutcome.value === "string");
    assertEquals(
      project.reads.filter((path) => path === "page.ts").length,
      1,
      "the follower reuses the shared resolution instead of starting over",
    );
  });

  it("keeps a shared resolution alive when a sibling resolution it joined is cancelled", async () => {
    // Entries x and y both import m. One render leads the resolutions of both
    // entries, and y starts m first, so x joins y's fetch of m. A second render
    // waits for x only. When the first render is aborted, y is cancelled (no
    // one else waits for it), but x must still resolve for the second render.
    const sourceByPath = new Map<string, string>([
      ["x.ts", `import { m } from "./m.js"; export const x = [m];`],
      ["y.ts", `import { m } from "./m.js"; export const y = [m];`],
      ["m.ts", `export const m = "m";`],
    ]);
    const xReadStarted = Promise.withResolvers<void>();
    const firstMReadStarted = Promise.withResolvers<void>();
    const releaseFirstMRead = Promise.withResolvers<void>();
    releases.push(() => releaseFirstMRead.resolve());
    let mReads = 0;
    const adapter = createMockAdapter();
    for (const [path, source] of sourceByPath) adapter.fs.files.set(path, source);
    adapter.fs.resolveFile = (path: string) =>
      Promise.resolve(sourceByPath.has(`${path}.ts`) ? `${path}.ts` : null);
    const readExact = adapter.fs.readFileBytesWithinLimit!.bind(adapter.fs);
    adapter.fs.readFileBytesWithinLimit = async (path: string, byteLimit: number) => {
      if (path === "x.ts") {
        xReadStarted.resolve();
        await firstMReadStarted.promise;
      }
      if (path === "m.ts" && mReads++ === 0) {
        firstMReadStarted.resolve();
        await releaseFirstMRead.promise;
      }
      return await readExact(path, byteLimit);
    };

    // Learn when x's resolution has joined y's in-flight fetch of m.
    const xJoinedM = Promise.withResolvers<void>();
    const watchingLogger: typeof rendererLogger = {
      ...rendererLogger,
      debug: (message: string, ...args: unknown[]) => {
        if (message.includes("Waiting for in-flight module")) xJoinedM.resolve();
        return rendererLogger.debug(message, ...args);
      },
    };

    const dirs = await newDirs("vf-cancel-sibling");
    const strictRender = (logger: typeof rendererLogger, signal?: AbortSignal) =>
      createModuleFetcherContext(
        dirs.esmCacheDir,
        adapter,
        dirs.projectDir,
        "p-cancel-sibling",
        {
          contentSourceId: "release-1",
          strictMissingModules: true,
          logger,
          ...(signal ? { signal } : {}),
        },
      );
    const controller = new AbortController();
    const leader = strictRender(watchingLogger, controller.signal);
    const follower = strictRender(rendererLogger);

    const leaderY = fetchAndCacheModule("/_vf_modules/y.js", leader);
    const leaderX = fetchAndCacheModule("/_vf_modules/x.js", leader);
    // The follower joins x only once the leader's resolution of x is running,
    // so the leader's render, not the follower's, resolves x.
    await step(xReadStarted.promise, "the leader reads x");
    const followerX = fetchAndCacheModule("/_vf_modules/x.js", follower);
    await step(xJoinedM.promise, "x joins y's fetch of m");

    controller.abort(new Error("leader cancelled"));
    for (const fetch of [leaderX, leaderY]) {
      const outcome = await settleWithin(fetch, PROMPT_MS);
      assert(outcome !== "still-running", "the aborted render must detach promptly");
      assertEquals(outcome.status, "rejected");
    }

    // y's fetch of m now fails with the aborted render's reason.
    releaseFirstMRead.resolve();
    const followerOutcome = await settleWithin(followerX, STEP_MS);
    assert(followerOutcome !== "still-running");
    assertEquals(
      followerOutcome.status,
      "fulfilled",
      followerOutcome.status === "rejected"
        ? `the follower must not fail with another render's abort: ${followerOutcome.reason}`
        : undefined,
    );
    assert(followerOutcome.status === "fulfilled" && typeof followerOutcome.value === "string");
  });
});
