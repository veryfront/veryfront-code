import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createDependencyHashCache,
  type DependencyHashCache,
} from "#veryfront/cache/dependency-graph.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { projectUsesExperimentalDecorators } from "#veryfront/transforms/shared/decorator-options.ts";

function fixture() {
  let content: string | undefined;
  let version = 1;
  let identity = "project:main";
  let reads = 0;
  let failure: Error | undefined;
  let freshnessFailure: Error | undefined;
  let freshnessChecks = 0;
  const adapter = {
    ...denoAdapter,
    fs: Object.assign(Object.create(denoAdapter.fs), {
      getSourceSnapshotIdentity: () => identity,
      getSourceSnapshotVersion: () => version,
      ensureSourceSnapshotFresh: () => {
        freshnessChecks++;
        return freshnessFailure ? Promise.reject(freshnessFailure) : Promise.resolve();
      },
      readFileBytesWithinLimit: () => {
        reads++;
        if (failure) return Promise.reject(failure);
        if (content === undefined) {
          return Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
        }
        return Promise.resolve(new TextEncoder().encode(content));
      },
    }),
  };
  return {
    read: (dir = "/virtual-project", graph?: DependencyHashCache) =>
      projectUsesExperimentalDecorators(dir, adapter, graph),
    reads: () => reads,
    freshnessChecks: () => freshnessChecks,
    failFreshness: () => {
      freshnessFailure = new Error("snapshot unavailable");
    },
    edit: (enabled?: boolean) => {
      content = enabled === undefined ? undefined : JSON.stringify({
        compilerOptions: { experimentalDecorators: enabled },
      });
      version++;
    },
    switchSource: (next: string) => {
      identity = next;
    },
    fail: (next?: Error) => {
      failure = next;
    },
  };
}

describe("hosted decorator settings", () => {
  it("shares concurrent and sequential missing-file lookups across files", async () => {
    const project = fixture();
    assertEquals(
      await Promise.all(Array.from({ length: 44 }, () => project.read())),
      Array(44).fill(false),
    );
    assertEquals(await project.read(), false);
    assertEquals(project.reads(), 1);
  });

  it("shares present settings and isolates request authorities", async () => {
    const project = fixture();
    project.edit(true);
    for (const token of ["fixture-a", "fixture-b"]) {
      await runWithRequestContext(
        { token, projectSlug: "fixture", productionMode: false },
        async () => {
          assertEquals(await project.read(), true);
          assertEquals(await project.read(), true);
        },
      );
    }
    assertEquals(project.reads(), 2);
  });

  it("retries a failed read in the same dependency graph", async () => {
    const project = fixture();
    const graph = createDependencyHashCache();
    project.edit(true);
    project.fail(new Error("unavailable"));
    assertEquals(await project.read(undefined, graph), false);
    project.fail();
    assertEquals(await project.read(undefined, graph), true);
    assertEquals(project.reads(), 2);
  });

  it("keeps one setting per graph across Preview edits, while new graphs refresh", async () => {
    const project = fixture();
    const graph = createDependencyHashCache();
    assertEquals(await project.read(undefined, graph), false);
    project.edit(true);
    assertEquals(await project.read(undefined, graph), false);
    assertEquals(project.freshnessChecks(), 1);
    assertEquals(await project.read(undefined, createDependencyHashCache()), true);
    assertEquals(project.reads(), 2);
  });

  it("uses the graph setting without refreshing source metadata", async () => {
    const project = fixture();
    const graph = createDependencyHashCache();
    project.edit(true);
    assertEquals(await project.read(undefined, graph), true);
    project.failFreshness();
    assertEquals(await project.read(undefined, graph), true);
    assertEquals(project.freshnessChecks(), 1);
    assertEquals(project.reads(), 1);
  });

  it("reads directly when freshness metadata fails, with and without a graph", async () => {
    for (const graph of [undefined, createDependencyHashCache()]) {
      const project = fixture();
      project.edit(true);
      project.failFreshness();
      assertEquals(await project.read(undefined, graph), true);
      project.edit(false);
      assertEquals(await project.read(undefined, graph), graph !== undefined);
      assertEquals(project.reads(), graph ? 1 : 2);
    }
  });

  it("observes Preview config additions, changes and deletions", async () => {
    const project = fixture();
    assertEquals(await project.read(), false);
    project.edit(true);
    assertEquals(await project.read(), true);
    project.edit(false);
    assertEquals(await project.read(), false);
    project.edit();
    assertEquals(await project.read(), false);
    assertEquals(project.reads(), 4);
  });

  it("isolates projects, directories, branches and releases", async () => {
    const first = fixture();
    const second = fixture();
    second.edit(true);
    assertEquals(await first.read(), false);
    assertEquals(await second.read(), true);
    assertEquals(await second.read("/another-project"), true);
    second.switchSource("project:feature");
    assertEquals(await second.read(), true);
    second.switchSource("project:release-2");
    assertEquals(await second.read(), true);
    assertEquals(second.reads(), 4);
  });

  it("retries failed or refused reads instead of remembering missing settings", async () => {
    for (const status of [403, 500]) {
      const project = fixture();
      project.edit(true);
      project.fail(Object.assign(new Error("read failed"), { status }));
      assertEquals(await project.read(), false);
      project.fail();
      assertEquals(await project.read(), true);
      assertEquals(project.reads(), 2);
    }
  });
});
