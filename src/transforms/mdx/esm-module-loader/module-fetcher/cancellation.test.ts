import "#veryfront/schemas/_test-setup.ts";
/** @module transforms/mdx/esm-module-loader/module-fetcher/cancellation.test */

import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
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

/**
 * Cache and project directories that are never created: every resolution in
 * this file is cancelled before it could write a module. Resolutions that run
 * to completion are covered by the module-loading integration tests.
 */
const DIRS = {
  esmCacheDir: "/virtual-cancellation/cache",
  projectDir: "/virtual-cancellation/project",
};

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

  const adapter = createMockAdapter();
  for (const [path, source] of sourceByPath) adapter.fs.files.set(path, source);
  adapter.fs.resolveFile = (path: string) => {
    const candidate = `/virtual/${path}.ts`;
    return Promise.resolve(sourceByPath.has(candidate) ? candidate : null);
  };
  const readExact = adapter.fs.readFileBytesWithinLimit!.bind(adapter.fs);
  adapter.fs.readFileBytesWithinLimit = async (path: string, byteLimit: number) => {
    if (path.startsWith("/virtual/")) reads.push(path);
    if (path === "/virtual/page.ts") {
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

describe("module fetcher cancellation", () => {
  const releases: Array<() => void> = [];

  function newProject() {
    const project = createSlowProject();
    releases.push(project.releaseEntryRead);
    return project;
  }

  function newRender(adapter: RuntimeAdapter, projectId: string, signal?: AbortSignal) {
    return createModuleFetcherContext(DIRS.esmCacheDir, adapter, DIRS.projectDir, projectId, {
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
  });

  it("stops a slow module source when the render is aborted", async () => {
    const project = newProject();
    const controller = new AbortController();
    const render = newRender(project.adapter, "p-cancel-abort", controller.signal);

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
    const project = newProject();
    const render = newRender(project.adapter, "p-cancel-deadline");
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
});
