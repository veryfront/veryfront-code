import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { VeryfrontFSAdapter } from "./adapter.ts";
import { createAdapter } from "./adapter.test-helpers.ts";
import { MultiProjectFSAdapter } from "./multi-project-adapter.ts";
import type { ProxyFSAdapterManager } from "./proxy-manager.ts";
import { getCurrentRequestContext, runWithRequestContext } from "./request-context.ts";
import type { ResolvedContentContext } from "./types.ts";

const FILES = [
  { id: "id:config", path: "veryfront.config.ts", content: "export default {};" },
  { id: "id:task", path: "tasks/report.ts", content: "export default { id: 'report' };" },
];
const RELEASE: ResolvedContentContext = {
  sourceType: "environment",
  projectSlug: "test-project",
  environmentName: "production",
  releaseId: "release-1",
};
const BRANCH: ResolvedContentContext = {
  sourceType: "branch",
  projectSlug: "test-project",
  branch: "main",
};

/** An adapter on a distributed cache, counting downloads and listing uploads. */
function createHostedAdapter(source: ResolvedContentContext, files = () => FILES) {
  const adapter = createAdapter({
    veryfront: {
      apiBaseUrl: "https://api.example.com",
      apiToken: "test-token",
      projectSlug: "test-project",
      cache: { enabled: true },
    },
  });
  const counts = { downloads: 0, fileReads: 0, uploads: 0 };
  const internals = adapter as unknown as {
    client: Record<string, unknown>;
    cache: {
      isDistributed: () => boolean;
      setAsync: (key: string, value: unknown) => Promise<void>;
    };
  };
  const download = () => {
    counts.downloads++;
    return Promise.resolve(files().map((file) => ({ ...file, type: "file" })));
  };
  const readFile = () => {
    counts.fileReads++;
    return Promise.reject(new Error("A listed file must be read from memory"));
  };
  Object.assign(internals.client, {
    initialize: () => Promise.resolve(),
    getProjectSlug: () => "test-project",
    getProjectId: () => "project-123",
    getCachedProject: () => ({ provider: "veryfront", layout: "default" }),
    listAllFiles: download,
    listPublishedFiles: download,
    getFileContent: readFile,
    getPublishedFileContent: readFile,
  });
  internals.cache.isDistributed = () => true;
  const setAsync = internals.cache.setAsync.bind(internals.cache);
  internals.cache.setAsync = (key, value) => {
    // A distributed cache keeps nothing in this process, so do not store the
    // listing: only what the adapter itself retains may answer a read.
    if (!key.startsWith("files:")) return setAsync(key, value);
    counts.uploads++;
    return Promise.resolve();
  };
  adapter.setContentContext(source);
  return { adapter, counts };
}

function withCredential<T>(
  source: ResolvedContentContext,
  singleUseCredential: boolean,
  operation: () => Promise<T>,
): Promise<T> {
  return runWithRequestContext({
    projectSlug: "test-project",
    projectId: "project-123",
    token: "credential-a",
    productionMode: source.sourceType !== "branch",
    releaseId: source.releaseId,
    branch: source.branch,
    environmentName: source.environmentName,
    singleUseCredential,
  }, operation);
}

async function readProject(adapter: VeryfrontFSAdapter): Promise<void> {
  assertEquals(await adapter.readTextFile("tasks/report.ts"), FILES[1]!.content);
  assertEquals(await adapter.exists("veryfront.config.ts"), true);
  assertEquals((await adapter.getAllSourceFiles({ waitForWarmup: true })).length, FILES.length);
}

describe("file listing of a project run", () => {
  it("stays in memory and answers the whole run from one download", async () => {
    const { adapter, counts } = createHostedAdapter(RELEASE);
    try {
      await withCredential(RELEASE, true, async () => {
        await adapter.initialize();
        await readProject(adapter);
      });
      // Handlers enter their own context for the same credential, unmarked.
      await withCredential(RELEASE, false, () => readProject(adapter));
      assertEquals(counts, { downloads: 1, fileReads: 0, uploads: 0 });
    } finally {
      adapter.dispose();
    }
  });

  it("stays in memory when a later phase of the run refreshes it", async () => {
    let files = FILES;
    const { adapter, counts } = createHostedAdapter(RELEASE, () => files);
    try {
      await withCredential(RELEASE, true, () => adapter.initialize());
      files = [...FILES, { id: "id:new", path: "tasks/new.ts", content: "export default {};" }];
      await withCredential(RELEASE, false, async () => {
        await adapter.ensureSourceSnapshotFresh("test", undefined, true);
        const internals = adapter as unknown as { retainedFileList: unknown };
        internals.retainedFileList = null;
        assertEquals((await adapter.getAllSourceFiles({ waitForWarmup: true })).length, 3);
      });
      assertEquals(counts.downloads, 2);
      assertEquals(counts.uploads, 0);
    } finally {
      adapter.dispose();
    }
  });

  it("is still uploaded for interactive runs and page requests", async () => {
    const { adapter, counts } = createHostedAdapter(RELEASE);
    try {
      await withCredential(RELEASE, false, async () => {
        await adapter.initialize();
        await readProject(adapter);
      });
      assertEquals(counts, { downloads: 1, fileReads: 0, uploads: 1 });
    } finally {
      adapter.dispose();
    }
  });

  it("is still uploaded for a preview branch, whatever the credential", async () => {
    for (const singleUse of [true, false]) {
      const { adapter, counts } = createHostedAdapter(BRANCH);
      try {
        await withCredential(BRANCH, singleUse, async () => {
          await adapter.initialize();
          await readProject(adapter);
        });
        assertEquals(counts, { downloads: 1, fileReads: 0, uploads: 1 });
      } finally {
        adapter.dispose();
      }
    }
  });

  it("carries the marker from the request into the filesystem context", async () => {
    const manager = {
      getAdapter: () => Promise.resolve({}),
      dispose: () => {},
      getStats: () => ({}),
    } as unknown as ProxyFSAdapterManager;
    const fs = new MultiProjectFSAdapter({ type: "veryfront-api" }, manager);
    const marker = (singleUseCredential?: boolean) =>
      fs.runWithContext(
        "test-project",
        "credential-a",
        () => Promise.resolve(getCurrentRequestContext()?.singleUseCredential),
        "project-123",
        { productionMode: true, releaseId: "release-1", singleUseCredential },
      );
    assertEquals(await marker(true), true);
    assertEquals(await marker(), undefined);
  });
});
