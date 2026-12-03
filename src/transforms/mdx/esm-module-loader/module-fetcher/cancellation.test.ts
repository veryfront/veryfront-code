import "#veryfront/schemas/_test-setup.ts";
/** @module transforms/mdx/esm-module-loader/module-fetcher/cancellation.test */

import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir, remove } from "#veryfront/testing/deno-compat.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { __injectCachesForTests } from "#veryfront/transforms/esm/transform-cache.ts";
import { clearModulePathCache } from "../cache/index.ts";
import {
  createModuleFetcherContext,
  fetchAndCacheModule,
  TransformTreeTimeoutError,
} from "./index.ts";
import { fetchModuleViaHTTP } from "./http-fetcher.ts";
import { resetSharedModuleFetches } from "./shared-module-fetches.ts";
import { rendererLogger } from "#veryfront/utils";

/** How long a caller may take to give up after its abort or deadline. */
const PROMPT_MS = 1_000;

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
 * A project whose entry source read blocks until the test releases it, like a
 * slow remote project source. The entry imports `a`.
 */
function createSlowProject() {
  const sourceByPath = new Map<string, string>([
    ["/virtual/page.ts", `import { a } from "./a.js"; export const page = [a];`],
    ["/virtual/a.ts", `export const a = "a";`],
  ]);
  const reads: string[] = [];
  const entryReadStarted = Promise.withResolvers<void>();
  const releaseEntryRead = Promise.withResolvers<void>();

  const adapter = {
    env: { get: (_key: string) => undefined },
    fs: {
      resolveFile: (path: string) => {
        const candidate = `/virtual/${path}.ts`;
        return Promise.resolve(sourceByPath.has(candidate) ? candidate : null);
      },
      readFile: async (path: string) => {
        if (path.startsWith("/virtual/")) reads.push(path);
        if (path === "/virtual/page.ts") {
          entryReadStarted.resolve();
          await releaseEntryRead.promise;
        }
        const source = sourceByPath.get(path);
        if (source === undefined) throw new Error(`File not found: ${path}`);
        return source;
      },
    },
  } as unknown as RuntimeAdapter;

  return {
    adapter,
    reads,
    entryReadStarted: entryReadStarted.promise,
    releaseEntryRead: () => releaseEntryRead.resolve(),
  };
}

describe("module fetcher cancellation", () => {
  const tempDirs: string[] = [];
  const releases: Array<() => void> = [];

  async function tempDir(prefix: string): Promise<string> {
    const dir = await makeTempDir({ prefix });
    tempDirs.push(dir);
    return dir;
  }

  async function newProject(prefix: string) {
    const project = createSlowProject();
    releases.push(project.releaseEntryRead);
    return {
      project,
      dirs: {
        esmCacheDir: await tempDir(`${prefix}-cache-`),
        projectDir: await tempDir(`${prefix}-proj-`),
      },
    };
  }

  function newRender(
    adapter: RuntimeAdapter,
    projectId: string,
    dirs: { esmCacheDir: string; projectDir: string },
    signal?: AbortSignal,
  ) {
    return createModuleFetcherContext(dirs.esmCacheDir, adapter, dirs.projectDir, projectId, {
      contentSourceId: "release-1",
      strictMissingModules: false,
      logger: rendererLogger,
      ...(signal ? { signal } : {}),
    });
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

  it("stops a slow module source when the render is aborted", async () => {
    const { project, dirs } = await newProject("vf-cancel-abort");
    const controller = new AbortController();
    const render = newRender(project.adapter, "p-cancel-abort", dirs, controller.signal);

    const fetch = fetchAndCacheModule("/_vf_modules/page.js", render);
    await project.entryReadStarted;
    const reason = new Error("render cancelled");
    controller.abort(reason);

    const outcome = await settleWithin(fetch, PROMPT_MS);
    assert(outcome !== "still-running", "an aborted render must stop waiting for its modules");
    assertEquals(outcome.status, "rejected");
    assert(outcome.status === "rejected" && outcome.reason === reason);

    // The abandoned resolution must not go on to fetch the entry's imports, and
    // a non-strict render must not turn the abort into a stubbed module.
    project.releaseEntryRead();
    await delay(200);
    assertEquals(project.reads.includes("/virtual/a.ts"), false);
  });

  it("stops a slow module source when the transform deadline passes", async () => {
    const { project, dirs } = await newProject("vf-cancel-deadline");
    const render = newRender(project.adapter, "p-cancel-deadline", dirs);
    render.transformDeadline = Date.now() + 100;

    const fetch = fetchAndCacheModule("/_vf_modules/page.js", render);
    await project.entryReadStarted;

    const outcome = await settleWithin(fetch, PROMPT_MS);
    assert(outcome !== "still-running", "the transform tree must stop at its deadline");
    assertEquals(outcome.status, "rejected");
    assert(outcome.status === "rejected" && outcome.reason instanceof TransformTreeTimeoutError);

    project.releaseEntryRead();
    await delay(200);
    assertEquals(project.reads.includes("/virtual/a.ts"), false);
  });

  it("detaches an aborted render from a shared fetch that another render still needs", async () => {
    const { project, dirs } = await newProject("vf-cancel-shared");
    const controller = new AbortController();
    const leader = newRender(project.adapter, "p-cancel-shared", dirs, controller.signal);
    const follower = newRender(project.adapter, "p-cancel-shared", dirs);

    const leaderFetch = fetchAndCacheModule("/_vf_modules/page.js", leader);
    await project.entryReadStarted;
    const followerFetch = fetchAndCacheModule("/_vf_modules/page.js", follower);
    await delay(20);

    controller.abort(new Error("leader cancelled"));
    const leaderOutcome = await settleWithin(leaderFetch, PROMPT_MS);
    assert(leaderOutcome !== "still-running", "the aborted render must detach promptly");
    assertEquals(leaderOutcome.status, "rejected");

    project.releaseEntryRead();
    const followerOutcome = await settleWithin(followerFetch, 30_000);
    assert(followerOutcome !== "still-running");
    assertEquals(followerOutcome.status, "fulfilled");
    assert(followerOutcome.status === "fulfilled" && typeof followerOutcome.value === "string");
    assertEquals(
      project.reads.filter((path) => path === "/virtual/page.ts").length,
      1,
      "the follower reuses the shared resolution instead of starting over",
    );
  });

  it("aborts the local HTTP module fetch with the render", async () => {
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const fetchFn = ((_url: string, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
          once: true,
        });
      });
    }) as typeof fetch;
    const adapter = { env: { get: () => undefined } } as unknown as RuntimeAdapter;

    const pending = fetchModuleViaHTTP(
      "_vf_modules/page.js",
      adapter,
      () => Promise.resolve(null),
      rendererLogger,
      undefined,
      true,
      undefined,
      {
        fetchFn,
        moduleServerOrigin: "http://localhost:3001",
        timeoutMs: 60_000,
        signal: controller.signal,
      },
    );
    await delay(0);
    controller.abort(new Error("render cancelled"));

    const outcome = await settleWithin(pending, PROMPT_MS);
    assert(outcome !== "still-running", "the module fetch must stop with the render");
    assertEquals(outcome.status, "rejected");
    assertEquals(observedSignal?.aborted, true);
  });

  it("keeps a shared resolution alive when a sibling resolution it joined is cancelled", async () => {
    // Entries x and y both import m. One render leads the resolutions of both
    // entries, and y starts m first, so x joins y's fetch of m. A second render
    // waits for x only. When the first render is aborted, y is cancelled (no
    // one else waits for it), but x must still resolve for the second render.
    const sourceByPath = new Map<string, string>([
      ["/virtual/x.ts", `import { m } from "./m.js"; export const x = [m];`],
      ["/virtual/y.ts", `import { m } from "./m.js"; export const y = [m];`],
      ["/virtual/m.ts", `export const m = "m";`],
    ]);
    const firstMReadStarted = Promise.withResolvers<void>();
    const releaseFirstMRead = Promise.withResolvers<void>();
    releases.push(() => releaseFirstMRead.resolve());
    let mReads = 0;
    const adapter = {
      env: { get: (_key: string) => undefined },
      fs: {
        resolveFile: (path: string) => {
          const candidate = `/virtual/${path}.ts`;
          return Promise.resolve(sourceByPath.has(candidate) ? candidate : null);
        },
        readFile: async (path: string) => {
          if (path === "/virtual/x.ts") await firstMReadStarted.promise;
          if (path === "/virtual/m.ts" && mReads++ === 0) {
            firstMReadStarted.resolve();
            await releaseFirstMRead.promise;
          }
          const source = sourceByPath.get(path);
          if (source === undefined) throw new Error(`File not found: ${path}`);
          return source;
        },
      },
    } as unknown as RuntimeAdapter;

    // Learn when x's resolution has joined y's in-flight fetch of m.
    const xJoinedM = Promise.withResolvers<void>();
    const watchingLogger: typeof rendererLogger = {
      ...rendererLogger,
      debug: (message: string, ...args: unknown[]) => {
        if (message.includes("Waiting for in-flight module")) xJoinedM.resolve();
        return rendererLogger.debug(message, ...args);
      },
    };

    const dirs = {
      esmCacheDir: await tempDir("vf-cancel-sibling-cache-"),
      projectDir: await tempDir("vf-cancel-sibling-proj-"),
    };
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
    const followerX = fetchAndCacheModule("/_vf_modules/x.js", follower);
    await xJoinedM.promise;

    controller.abort(new Error("leader cancelled"));
    for (const fetch of [leaderX, leaderY]) {
      const outcome = await settleWithin(fetch, PROMPT_MS);
      assert(outcome !== "still-running", "the aborted render must detach promptly");
      assertEquals(outcome.status, "rejected");
    }

    // y's fetch of m now fails with the aborted render's reason.
    releaseFirstMRead.resolve();
    const followerOutcome = await settleWithin(followerX, 30_000);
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
