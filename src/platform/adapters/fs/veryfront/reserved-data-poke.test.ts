import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertNotEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  buildFileCacheKeyPrefix,
  buildFileListCacheKey,
  buildStatCacheKeyPrefix,
} from "./cache-keys.ts";
import { observeCachedSource } from "../cached-source-observation.ts";
import type { VeryfrontFSAdapter } from "./adapter.ts";
import { createAdapter, getAdapterTestTransport, waitFor } from "./adapter.test-helpers.ts";
import {
  addOwnedPendingInvalidation,
  addPendingInvalidation,
  addPendingPathInvalidations,
  clearAllPendingInvalidations,
  getPendingPathInvalidations,
  isPrefixBeingInvalidated,
} from "./invalidation-state.ts";
import { scopeFileOperationToRequestAuthority } from "./request-authority.ts";
import { runWithRequestContext } from "./request-context.ts";

type ListedFile = { path: string; version_id?: string; content?: string };
type FetchedFile = { path: string; content: string; id?: string; type?: string; size?: number };

interface AdapterHarness {
  adapter: VeryfrontFSAdapter;
  listCalls: () => number;
  getFileCalls: () => string[];
  /** Resolve the listing the next `listAllFiles` call is blocked on. */
  blockNextListing: () => {
    started: Promise<void>;
    release: (files: ListedFile[]) => void;
  };
  setListing: (files: ListedFile[]) => void;
  setRemoteFile: (path: string, file: FetchedFile | null | Error) => void;
  poke: (changedPaths: string[]) => void;
  internals: {
    clearMemoryCalls: number;
  };
  dispose: () => void;
}

const AGENT_SOURCE = { path: "agents/support.ts", version_id: "a1", content: "export default 1;" };
const NOTE_PATH = "knowledge/churn/note.md";
const MAIN_CONTEXT = {
  sourceType: "branch",
  projectSlug: "test-project",
  branch: "main",
} as const;

function note(content: string): ListedFile {
  return { path: NOTE_PATH, version_id: `note-${content}`, content };
}

async function createHarness(
  options: { initialFiles?: ListedFile[]; isAdapterInUse?: () => boolean; onEvict?: () => void } =
    {},
): Promise<AdapterHarness> {
  const adapter = createAdapter({
    veryfront: {
      apiBaseUrl: "https://api.example.com",
      apiToken: "test-token",
      projectSlug: "test-project",
      contentSource: { type: "branch", branch: "main" },
      cache: { enabled: true },
    },
    invalidationCallbacks: options.isAdapterInUse || options.onEvict
      ? { isAdapterInUse: options.isAdapterInUse, evictCurrentAdapter: options.onEvict }
      : undefined,
  });
  let listing: ListedFile[] = options.initialFiles ?? [AGENT_SOURCE, note("0")];
  let listCalls = 0;
  const getFileCalls: string[] = [];
  const remoteFiles = new Map<string, FetchedFile | null | Error>();
  let blocked: { started: () => void; promise: Promise<ListedFile[]> } | undefined;

  const client = (adapter as unknown as {
    client: {
      initialize: () => Promise<void>;
      getProjectSlug: () => string;
      getProjectId: () => string;
      getCachedProject: () => { provider: string; layout: string };
      listAllFiles: () => Promise<ListedFile[]>;
      getFile: (path: string) => Promise<FetchedFile>;
    };
  }).client;
  client.initialize = () => Promise.resolve();
  client.getProjectSlug = () => "test-project";
  client.getProjectId = () => "project-123";
  client.getCachedProject = () => ({ provider: "veryfront", layout: "default" });
  client.listAllFiles = () => {
    listCalls++;
    const current = blocked;
    if (current) {
      blocked = undefined;
      current.started();
      return current.promise;
    }
    return Promise.resolve(listing);
  };
  client.getFile = (path: string) => {
    getFileCalls.push(path);
    const remote = remoteFiles.get(path);
    if (remote instanceof Error) return Promise.reject(remote);
    if (remote === null) {
      return Promise.reject(Object.assign(new Error("Not Found"), { status: 404 }));
    }
    return Promise.resolve(remote ?? { path, content: "" });
  };

  const cacheInvalidation = adapter as unknown as { clearMemoryCaches: () => void };
  const internals = { clearMemoryCalls: 0 };
  const clearMemoryCaches = cacheInvalidation.clearMemoryCaches.bind(adapter);
  cacheInvalidation.clearMemoryCaches = () => {
    internals.clearMemoryCalls++;
    clearMemoryCaches();
  };

  await adapter.initialize();

  return {
    adapter,
    listCalls: () => listCalls,
    getFileCalls: () => getFileCalls,
    blockNextListing: () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<ListedFile[]>();
      blocked = { started: started.resolve, promise: release.promise };
      return { started: started.promise, release: release.resolve };
    },
    setListing: (files) => {
      listing = files;
    },
    setRemoteFile: (path, file) => {
      remoteFiles.set(path, file);
    },
    poke: (changedPaths) => {
      getAdapterTestTransport(adapter).poke({ changedPaths, branchName: "main" });
    },
    internals,
    dispose: () => adapter.dispose(),
  };
}

async function snapshotPaths(harness: AdapterHarness): Promise<string[]> {
  return (await observeCachedSource(harness.adapter))?.members.map((file) => file.path).sort() ??
    [];
}

async function snapshotHasContent(
  harness: AdapterHarness,
  path: string,
  content: string,
): Promise<boolean> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  const expected = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return (await observeCachedSource(harness.adapter))?.members.find((file) => file.path === path)
    ?.sha256 === expected;
}

/** Wait until every remote file request the pokes scheduled has been patched in. */
async function waitForPatch(harness: AdapterHarness, path: string, content: string) {
  await waitFor(async () => await snapshotHasContent(harness, path, content), 2_000);
}

/** Whether reads of every file in the harness branch bypass the snapshot. */
function wholeSourceBlocked(): boolean {
  return isPrefixBeingInvalidated(
    buildFileCacheKeyPrefix(MAIN_CONTEXT),
  );
}

/** Hold every patch fetch open and count the single-file content reads. */
function holdPatches(harness: AdapterHarness) {
  const client = (harness.adapter as unknown as {
    client: {
      getFile: (path: string) => Promise<FetchedFile>;
      getFileContent: (path: string) => Promise<string>;
      searchFiles: (pattern: string) => Promise<Array<{ path: string }>>;
    };
  }).client;
  const held: Array<{ path: string; reply: PromiseWithResolvers<FetchedFile> }> = [];
  const contentReads: string[] = [];
  const searches: string[] = [];
  client.getFile = (path) => {
    const reply = Promise.withResolvers<FetchedFile>();
    held.push({ path, reply });
    return reply.promise;
  };
  client.getFileContent = (path) => {
    contentReads.push(path);
    return Promise.resolve(`api:${path}`);
  };
  client.searchFiles = (pattern) => {
    searches.push(pattern);
    return Promise.resolve([]);
  };
  return {
    held,
    contentReads,
    searches,
    started: (count: number) => waitFor(() => Promise.resolve(held.length >= count), 2_000),
    releaseAll: (content: string) => {
      for (const { path, reply } of held.splice(0)) reply.resolve({ path, content });
    },
  };
}

describe("reserved data pokes", () => {
  afterEach(() => {
    clearAllPendingInvalidations();
  });

  it("does not supersede an agent startup refresh with data-file pokes", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const versionBefore = adapter.getSourceSnapshotVersion();
      const listing = harness.blockNextListing();
      const startup = adapter.ensureSourceSnapshotFresh("agent-source-config-start", {
        maxAgeMs: 0,
      });
      await listing.started;

      for (let write = 1; write <= 5; write++) {
        harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: `${write}` });
        harness.poke([NOTE_PATH]);
        assertEquals(adapter.getSourceSnapshotVersion(), versionBefore);
        await waitForPatch(harness, NOTE_PATH, `${write}`);
      }
      assertEquals(harness.internals.clearMemoryCalls, 0);

      // The listing predates every write; the patched note must survive it.
      listing.release([AGENT_SOURCE, note("0")]);
      await startup;

      assertEquals(harness.listCalls(), 2, "the startup refresh must apply on its first listing");
      assertExists(adapter.getSourceSnapshotIdentity());
      assertEquals(await snapshotHasContent(harness, NOTE_PATH, "5"), true);
      assertEquals(await adapter.readFile(NOTE_PATH), "5");
      assertExists(await adapter.getSourceSnapshotFingerprint({ purpose: "agent-config" }));
    } finally {
      harness.dispose();
    }
  });

  it("still supersedes an agent startup refresh with an agent-config poke", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const versionBefore = adapter.getSourceSnapshotVersion();
      const listing = harness.blockNextListing();
      const startup = adapter.ensureSourceSnapshotFresh("agent-source-config-start", {
        maxAgeMs: 0,
      });
      await listing.started;

      const editedAgent = { ...AGENT_SOURCE, version_id: "a2", content: "export default 2;" };
      harness.setListing([editedAgent, note("0")]);
      harness.poke([AGENT_SOURCE.path]);

      assertEquals(harness.internals.clearMemoryCalls, 1);
      assertNotEquals(adapter.getSourceSnapshotVersion(), versionBefore);

      listing.release([AGENT_SOURCE, note("0")]);
      await startup;

      assertEquals(harness.listCalls() >= 3, true, "the superseded refresh must list again");
      assertEquals(await snapshotHasContent(harness, AGENT_SOURCE.path, "export default 2;"), true);
      assertEquals(harness.getFileCalls(), []);
    } finally {
      harness.dispose();
    }
  });

  it("adds new data files and removes deleted ones without a listing", async () => {
    const created = "knowledge/churn/created.md";
    const harness = await createHarness();
    try {
      harness.setRemoteFile(created, { path: created, content: "new", size: 3, type: "file" });
      harness.poke([created]);
      await waitForPatch(harness, created, "new");
      assertEquals(await snapshotPaths(harness), [AGENT_SOURCE.path, created, NOTE_PATH].sort());
      assertEquals(await harness.adapter.exists(created), true);
      const createdStat = await harness.adapter.stat(created);
      assertEquals(Number.isNaN(createdStat.mtime?.getTime()), false);

      harness.setRemoteFile(NOTE_PATH, null);
      harness.poke([NOTE_PATH]);
      await waitFor(async () => !(await snapshotPaths(harness)).includes(NOTE_PATH), 2_000);
      assertEquals(await snapshotPaths(harness), [AGENT_SOURCE.path, created].sort());
      assertEquals(harness.listCalls(), 1, "only the initial listing may run");
      assertEquals(harness.internals.clearMemoryCalls, 0);

      const context = harness.adapter.getContentContext();
      assertExists(context);
      const cached = await (harness.adapter as unknown as {
        cache: { getAsync: <T>(key: string) => Promise<T | undefined> };
      }).cache.getAsync<ListedFile[]>(buildFileListCacheKey(context));
      assertEquals(cached, undefined, "the cached pre-write listing must not answer later reads");
    } finally {
      harness.dispose();
    }
  });

  it("invalidates the whole snapshot when a data file cannot be fetched", async () => {
    const harness = await createHarness();
    try {
      const versionBefore = harness.adapter.getSourceSnapshotVersion();
      harness.setRemoteFile(NOTE_PATH, new Error("upstream unavailable"));
      harness.poke([NOTE_PATH]);
      await waitFor(() => Promise.resolve(harness.internals.clearMemoryCalls === 1), 2_000);
      await waitFor(() => Promise.resolve(harness.listCalls() === 2), 2_000);
      assertNotEquals(harness.adapter.getSourceSnapshotVersion(), versionBefore);
    } finally {
      harness.dispose();
    }
  });

  it("invalidates the whole snapshot for an idle adapter", async () => {
    const harness = await createHarness({ isAdapterInUse: () => false });
    try {
      harness.poke([NOTE_PATH]);
      await waitFor(() => Promise.resolve(harness.internals.clearMemoryCalls === 1), 2_000);
      assertEquals(harness.getFileCalls(), []);
    } finally {
      harness.dispose();
    }
  });

  it("invalidates the whole snapshot when a poke mixes data and source paths", async () => {
    const harness = await createHarness();
    try {
      harness.poke([NOTE_PATH, AGENT_SOURCE.path]);
      assertEquals(harness.internals.clearMemoryCalls, 1);
      await waitFor(() => Promise.resolve(harness.listCalls() === 2), 2_000);
      assertEquals(harness.getFileCalls(), []);
    } finally {
      harness.dispose();
    }
  });

  it("keeps a data patch that lands while a pushed listing is in flight", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const listing = harness.blockNextListing();
      const refresh = adapter.refreshSourceSnapshot("pushed-listing-test");
      await listing.started;

      harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: "patched" });
      harness.poke([NOTE_PATH]);
      await waitForPatch(harness, NOTE_PATH, "patched");

      listing.release([AGENT_SOURCE, note("listed-before-write")]);
      await refresh;
      assertEquals(await snapshotHasContent(harness, NOTE_PATH, "patched"), true);
    } finally {
      harness.dispose();
    }
  });

  it("drops a data reply older than a listing that started after it", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const context = adapter.getContentContext();
      assertExists(context);
      const internals = adapter as unknown as {
        client: { getFile: (path: string) => Promise<FetchedFile> };
      };
      const reply = Promise.withResolvers<FetchedFile>();
      internals.client.getFile = () => reply.promise;

      const lateReply = adapter.refreshReservedDataPaths([NOTE_PATH]);
      harness.setListing([AGENT_SOURCE, note("v2")]);
      await adapter.refreshSourceSnapshot("newer-listing-test");
      reply.resolve({ path: NOTE_PATH, content: "v1" });
      await lateReply;

      assertEquals(await snapshotHasContent(harness, NOTE_PATH, "v2"), true);
    } finally {
      harness.dispose();
    }
  });

  it("classifies writes by the agent discovery roots a run reported", async () => {
    const skillDoc = "knowledge/research/SKILL.md";
    const skillReference = "knowledge/research/references/sources.md";
    const harness = await createHarness({
      initialFiles: [AGENT_SOURCE, note("0"), {
        path: skillDoc,
        version_id: "s1",
        content: "---\nname: research\n---",
      }, { path: skillReference, version_id: "r1", content: "old" }],
    });
    try {
      const { adapter } = harness;
      // No run has reported discovery roots yet.
      assertEquals(await adapter.refreshReservedDataPaths([NOTE_PATH]), "definition");

      await adapter.getSourceSnapshotFingerprint({
        purpose: "agent-config",
        agentMarkdownPaths: ["agents"],
        skillMarkdownPaths: ["knowledge"],
      });
      assertEquals(await adapter.refreshReservedDataPaths([NOTE_PATH]), "data");
      assertEquals(await adapter.refreshReservedDataPaths([skillDoc]), "definition");
      assertEquals(await adapter.refreshReservedDataPaths([skillReference]), "definition");
      assertEquals(
        await adapter.refreshReservedDataPaths(["evals/reports/run-1.json"]),
        "data",
      );
      assertEquals(await adapter.refreshReservedDataPaths([AGENT_SOURCE.path]), undefined);

      // Another branch may configure other roots; forget the reported ones.
      adapter.setRequestBranch("draft");
      adapter.setRequestBranch(null);
      await adapter.ensureSourceSnapshotFresh("reselect", { maxAgeMs: 0 });
      assertEquals(await adapter.refreshReservedDataPaths([NOTE_PATH]), "definition");
    } finally {
      harness.dispose();
    }
  });

  it("only patches a path with the newest reply for it", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const client = (adapter as unknown as {
        client: { getFile: (path: string) => Promise<FetchedFile> };
      }).client;
      const older = Promise.withResolvers<FetchedFile>();
      let calls = 0;
      client.getFile = (path) => {
        calls++;
        return calls === 1 ? older.promise : Promise.resolve({ path, content: "newer" });
      };

      const first = adapter.refreshReservedDataPaths([NOTE_PATH]);
      await adapter.refreshReservedDataPaths([NOTE_PATH]);
      older.resolve({ path: NOTE_PATH, content: "older" });
      await first;

      assertEquals(await snapshotHasContent(harness, NOTE_PATH, "newer"), true);
    } finally {
      harness.dispose();
    }
  });

  it("serves the patched data file to reads under another request credential", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const runContext = { projectSlug: "test-project", token: "run-token", branch: "main" };
      assertEquals(await runWithRequestContext(runContext, () => adapter.readFile(NOTE_PATH)), "0");
      const listsBeforeWrite = harness.listCalls();

      harness.setListing([AGENT_SOURCE, note("1")]);
      harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: "1" });
      harness.poke([NOTE_PATH]);
      await waitForPatch(harness, NOTE_PATH, "1");

      assertEquals(await runWithRequestContext(runContext, () => adapter.readFile(NOTE_PATH)), "1");
      assertEquals(await adapter.readFile(NOTE_PATH), "1");
      assertEquals(harness.internals.clearMemoryCalls, 0);
      assertEquals(harness.listCalls() - listsBeforeWrite <= 1, true);
    } finally {
      harness.dispose();
    }
  });

  it("drops a listing retained for another source instead of patching it", async () => {
    const harness = await createHarness();
    try {
      const internals = harness.adapter as unknown as {
        retainedFileList: { cacheKey: string; files: ListedFile[] } | null;
      };
      assertExists(internals.retainedFileList);
      internals.retainedFileList.cacheKey = "files:branch:test-project:other";
      harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: "patched" });

      assertEquals(await harness.adapter.refreshReservedDataPaths([NOTE_PATH]), "definition");
      assertEquals(internals.retainedFileList, null);
      assertEquals(await snapshotHasContent(harness, NOTE_PATH, "patched"), true);
    } finally {
      harness.dispose();
    }
  });

  it("refuses to patch more data files than one poke may name", async () => {
    const harness = await createHarness();
    try {
      const paths = Array.from({ length: 17 }, (_, index) => `knowledge/bulk/${index}.md`);
      assertEquals(harness.adapter.canPatchReservedDataPaths(paths), false);
      assertEquals(harness.adapter.canPatchReservedDataPaths(paths.slice(0, 16)), true);
      assertEquals(harness.adapter.canPatchReservedDataPaths([]), false);
    } finally {
      harness.dispose();
    }
  });

  it("keeps serving unrelated files from the snapshot during a burst of data pokes", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const patches = holdPatches(harness);
      for (let write = 0; write < 5; write++) harness.poke([NOTE_PATH]);

      const assertUnrelatedFromSnapshot = async () => {
        assertEquals(await adapter.readFile(AGENT_SOURCE.path), AGENT_SOURCE.content);
        assertEquals((await adapter.stat(AGENT_SOURCE.path)).isFile, true);
        assertEquals((await adapter.stat("agents")).isDirectory, true);
        assertEquals((await adapter.readdir("agents")).map((entry) => entry.name), ["support.ts"]);
        assertEquals(await adapter.resolveFile("agents/support"), AGENT_SOURCE.path);
        assertEquals(harness.listCalls(), 1, "unrelated files must not list the source");
        assertEquals(patches.contentReads, []);
        assertEquals(patches.searches, []);
      };
      await assertUnrelatedFromSnapshot();
      await patches.started(1);
      await assertUnrelatedFromSnapshot();
      assertEquals(wholeSourceBlocked(), false);

      // The named file and the folder that lists it still bypass the snapshot.
      assertEquals(await adapter.readFile(NOTE_PATH), `api:${NOTE_PATH}`);
      harness.setListing([AGENT_SOURCE, { ...note("1"), path: "knowledge/churn/other.md" }]);
      assertEquals(
        (await adapter.readdir("knowledge/churn")).map((entry) => entry.name),
        ["other.md"],
      );
      assertEquals(harness.listCalls(), 2);
      assertEquals(await adapter.exists(NOTE_PATH), false);
      assertEquals(harness.listCalls(), 3);

      // What those reads fetched must not become everyone's snapshot.
      assertEquals(await adapter.resolveFile("agents/support"), AGENT_SOURCE.path);
      assertEquals((await adapter.readdir("agents")).length, 1);
      assertEquals(harness.listCalls(), 3);

      patches.releaseAll("patched");
      await waitForPatch(harness, NOTE_PATH, "patched");
      await waitFor(async () => await adapter.readFile(NOTE_PATH) === "patched", 2_000);
      assertEquals(
        (await adapter.readdir("knowledge/churn")).map((entry) => entry.name),
        ["note.md"],
      );
      assertEquals(harness.listCalls(), 3);
    } finally {
      harness.dispose();
    }
  });

  it("does not answer for a new data file from the listing that predates it", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const created = "knowledge/fresh/created.md";
      holdPatches(harness);
      assertEquals(await adapter.exists("knowledge/fresh"), false);
      assertEquals(await adapter.resolveFile("knowledge/fresh/created"), null);

      harness.setListing([AGENT_SOURCE, note("0"), { path: created, content: "new" }]);
      harness.poke([created]);

      assertEquals(await adapter.exists(created), true);
      assertEquals(await adapter.exists("knowledge/fresh"), true);
      assertEquals(await adapter.resolveFile("knowledge/fresh/created"), created);
      assertEquals(
        (await adapter.readdir("knowledge")).map((entry) => entry.name).sort(),
        ["churn", "fresh"],
      );
    } finally {
      harness.dispose();
    }
  });

  it("blocks the named file for a poke that spells its path differently", async () => {
    const harness = await createHarness();
    try {
      const patches = holdPatches(harness);
      harness.poke([`/./${NOTE_PATH}`, `./${NOTE_PATH.replace("/", "//")}`]);
      assertEquals(await harness.adapter.readFile(NOTE_PATH), `api:${NOTE_PATH}`);
      assertEquals(patches.contentReads, [NOTE_PATH]);
    } finally {
      harness.dispose();
    }
  });

  for (const spelling of [`/./${NOTE_PATH}`, `/${NOTE_PATH}`, NOTE_PATH.replace("/", "//")]) {
    it(`patches and drops the cached entries of a file poked as ${spelling}`, async () => {
      const harness = await createHarness();
      try {
        const deleted: string[] = [];
        const cache = (harness.adapter as unknown as {
          cache: {
            deleteByPrefixAndSuffixAsync: (prefix: string, suffix: string) => Promise<number>;
          };
        }).cache;
        const deleteAsync = cache.deleteByPrefixAndSuffixAsync.bind(cache);
        cache.deleteByPrefixAndSuffixAsync = (prefix, suffix) => {
          deleted.push(`${prefix.split(":")[0]} ${suffix}`);
          return deleteAsync(prefix, suffix);
        };
        harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: "1" });
        harness.poke([spelling]);
        await waitFor(() => Promise.resolve(deleted.length > 0), 2_000);

        assertEquals(harness.getFileCalls(), [NOTE_PATH]);
        assertEquals(await snapshotHasContent(harness, NOTE_PATH, "1"), true);
        assertEquals(await snapshotPaths(harness), [AGENT_SOURCE.path, NOTE_PATH]);
        assertEquals(deleted.sort(), [
          "dir ",
          "dir knowledge",
          "dir knowledge/churn",
          `file ${NOTE_PATH}`,
          `stat ${NOTE_PATH}`,
        ]);
        assertEquals(harness.listCalls(), 1);
      } finally {
        harness.dispose();
      }
    });
  }

  it("drops a folder from every ancestor when its last file is deleted", async () => {
    const other = "knowledge/other/kept.md";
    const harness = await createHarness({
      initialFiles: [AGENT_SOURCE, note("0"), { path: other, content: "kept" }],
    });
    try {
      const { adapter } = harness;
      const names = async (path: string) =>
        (await adapter.readdir(path)).map((entry) => entry.name).sort();
      // Fill the cached listings with the folder that is about to disappear.
      assertEquals(await names(""), ["agents", "knowledge"]);
      assertEquals(await names("knowledge"), ["churn", "other"]);
      assertEquals(await adapter.exists("knowledge/churn"), true);

      const patches = holdPatches(harness);
      harness.setListing([AGENT_SOURCE, { path: other, content: "kept" }]);
      harness.poke([NOTE_PATH]);
      await patches.started(1);
      assertEquals(await names("knowledge"), ["other"]);
      assertEquals(await adapter.exists("knowledge/churn"), false);
      assertEquals(await names(""), ["agents", "knowledge"]);

      const listings = harness.listCalls();
      assertEquals(await names("knowledge/other"), ["kept.md"]);
      assertEquals((await adapter.stat("knowledge/other")).isDirectory, true);
      assertEquals(await names("agents"), ["support.ts"]);
      assertEquals(harness.listCalls(), listings, "unrelated folders must not list the source");

      for (const { reply } of patches.held) {
        reply.reject(Object.assign(new Error("Not Found"), { status: 404 }));
      }
      await waitFor(async () => !(await snapshotPaths(harness)).includes(NOTE_PATH), 2_000);
      await waitFor(
        () =>
          Promise.resolve(
            getPendingPathInvalidations(buildFileCacheKeyPrefix(MAIN_CONTEXT)).length === 0,
          ),
        2_000,
      );
      const listingsAfterRelease = harness.listCalls();
      assertEquals(await names("knowledge"), ["other"]);
      assertEquals(await adapter.exists("knowledge/churn"), false);
      assertEquals(harness.listCalls(), listingsAfterRelease);
    } finally {
      harness.dispose();
    }
  });

  for (const released of [false, true]) {
    const when = released ? "after the marks are released" : "while the file is marked";
    it(`does not join a read from before the latest data poke ${when}`, async () => {
      const harness = await createHarness({
        initialFiles: [AGENT_SOURCE, { path: NOTE_PATH, version_id: "n0" }],
      });
      try {
        const { adapter } = harness;
        const client = (adapter as unknown as {
          client: { getFileContent: (path: string) => Promise<string> };
        }).client;
        const replies: PromiseWithResolvers<string>[] = [];
        client.getFileContent = () => {
          const reply = Promise.withResolvers<string>();
          replies.push(reply);
          return reply.promise;
        };
        const source = buildFileCacheKeyPrefix(MAIN_CONTEXT);
        const release: Array<() => void> = [];
        if (!released) release.push(addPendingPathInvalidations(source, [NOTE_PATH]));
        const before = adapter.readFile(NOTE_PATH);
        await waitFor(() => Promise.resolve(replies.length === 1), 2_000);

        release.push(addPendingPathInvalidations(source, [NOTE_PATH]));
        if (released) { for (const done of release) done(); }
        const after = adapter.readFile(NOTE_PATH);
        const joined = adapter.readFile(NOTE_PATH);
        await new Promise((resolve) => setTimeout(resolve, 10));
        assertEquals(replies.length, 2, "only reads of the same generation may share a request");
        replies[1]!.resolve("after the second write");
        replies[0]!.resolve("before the second write");
        assertEquals(await before, "before the second write");
        assertEquals(await after, "after the second write");
        assertEquals(await joined, "after the second write");
        for (const done of release) done();
      } finally {
        harness.dispose();
      }
    });
  }

  it("does not join an open read when a second data poke arrives", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const patches = holdPatches(harness);
      const client = (adapter as unknown as {
        client: { getFileContent: (path: string) => Promise<string> };
      }).client;
      const first = Promise.withResolvers<string>();
      let reads = 0;
      client.getFileContent = () => ++reads === 1 ? first.promise : Promise.resolve("second");
      harness.poke([NOTE_PATH]);
      const before = adapter.readFile(NOTE_PATH);
      await waitFor(() => Promise.resolve(reads === 1), 2_000);
      await patches.started(1);
      harness.poke([NOTE_PATH]);
      const after = adapter.readFile(NOTE_PATH);
      await new Promise((resolve) => setTimeout(resolve, 10));
      first.resolve("first");
      assertEquals(await after, "second");
      assertEquals(await before, "first");
    } finally {
      harness.dispose();
    }
  });

  const lookups: Array<[string, number, (adapter: VeryfrontFSAdapter) => Promise<unknown>]> = [
    ["readdir", 1, async (adapter) => (await adapter.readdir("knowledge/churn")).length === 0],
    ["resolveFile", 1, async (adapter) => await adapter.resolveFile(NOTE_PATH) === null],
    ["exists of the file", 1, async (adapter) => !(await adapter.exists(NOTE_PATH))],
    ["exists of its folder", 1, async (adapter) => !(await adapter.exists("knowledge/churn"))],
    ["readFile", 0, (adapter) => adapter.readFile(NOTE_PATH).then(() => false, () => true)],
    [
      "readFileBytes",
      0,
      (adapter) => adapter.readFileBytes(NOTE_PATH).then(() => false, () => true),
    ],
    [
      "readOptionalTextFile",
      0,
      (adapter) => adapter.readOptionalTextFile(NOTE_PATH).then(() => false, () => true),
    ],
  ];
  for (const [name, listings, isMissing] of lookups) {
    it(`does not recover the source snapshot after a marked ${name} miss`, async () => {
      const harness = await createHarness();
      try {
        const { adapter } = harness;
        const patches = holdPatches(harness);
        const missing = () =>
          Promise.reject(Object.assign(new Error("Not Found"), { status: 404 }));
        Object.assign((adapter as unknown as { client: object }).client, {
          getFileContent: missing,
          getFileContentBytesWithinLimit: missing,
          getOptionalFileContent: missing,
        });
        harness.setListing([AGENT_SOURCE]);
        harness.poke([NOTE_PATH]);
        await patches.started(1);
        const before = harness.listCalls();
        const version = adapter.getSourceSnapshotVersion();
        assertEquals(await isMissing(adapter), true);
        assertEquals(harness.listCalls() - before, listings);
        assertEquals(adapter.getSourceSnapshotVersion(), version);
        assertEquals((await snapshotPaths(harness)).includes(NOTE_PATH), true);
      } finally {
        harness.dispose();
      }
    });
  }

  it("still recovers an empty listing while the whole source is invalidated", async () => {
    const harness = await createHarness();
    try {
      const release = addOwnedPendingInvalidation(buildFileCacheKeyPrefix(MAIN_CONTEXT));
      harness.setListing([AGENT_SOURCE]);
      assertEquals(await harness.adapter.readdir("knowledge/churn"), []);
      assertEquals(harness.listCalls() > 2, true);
      assertEquals(await snapshotPaths(harness), [AGENT_SOURCE.path]);
      release();
    } finally {
      harness.dispose();
    }
  });

  const racedLookups: Array<[string, (adapter: VeryfrontFSAdapter) => Promise<unknown>]> = [
    ["stat of the file", (adapter) => adapter.exists(NOTE_PATH)],
    ["stat of its folder", (adapter) => adapter.exists("knowledge/churn")],
    [
      "readdir of its folder",
      async (adapter) => (await adapter.readdir("knowledge/churn")).length > 0,
    ],
    [
      "readdir above its folder",
      async (adapter) =>
        (await adapter.readdir("knowledge")).some((entry) => entry.name === "churn"),
    ],
    ["resolveFile", async (adapter) => await adapter.resolveFile("knowledge/churn/note") !== null],
  ];
  for (const [name, isPresent] of racedLookups) {
    for (const present of [false, true]) {
      it(`lists again when a newer poke ${present ? "creates" : "deletes"} a file during ${name}`, async () => {
        const harness = await createHarness();
        try {
          const { adapter } = harness;
          const patches = holdPatches(harness);
          harness.poke([NOTE_PATH]);
          await patches.started(1);
          const before = harness.listCalls();
          const stale = harness.blockNextListing();
          const lookup = isPresent(adapter);
          await stale.started;
          harness.setListing(present ? [AGENT_SOURCE, note("1")] : [AGENT_SOURCE]);
          harness.poke([NOTE_PATH]);
          stale.release(present ? [AGENT_SOURCE] : [AGENT_SOURCE, note("0")]);
          assertEquals(await lookup, present);
          assertEquals(harness.listCalls() - before, 2);
        } finally {
          harness.dispose();
        }
      });
    }
  }

  it("stops listing again after three attempts and ignores unrelated pokes", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const source = buildFileCacheKeyPrefix(MAIN_CONTEXT);
      const client = (adapter as unknown as {
        client: { listAllFiles: () => Promise<ListedFile[]> };
      }).client;
      const releases = [addPendingPathInvalidations(source, [NOTE_PATH])];
      for (
        const [poked, expected] of [[NOTE_PATH, 3], ["knowledge/other/x.md", 1]] as const
      ) {
        let listings = 0;
        client.listAllFiles = () => {
          listings++;
          releases.push(addPendingPathInvalidations(source, [poked]));
          return Promise.resolve([AGENT_SOURCE, note(`${listings}`)]);
        };
        assertEquals(
          (await adapter.readdir("knowledge/churn")).map((entry) => entry.name),
          ["note.md"],
        );
        assertEquals(listings, expected);
      }
      for (const release of releases) release();
      // Nothing seen during the burst was cached.
      client.listAllFiles = () => Promise.resolve([AGENT_SOURCE, note("0")]);
      assertEquals(await adapter.exists(NOTE_PATH), true);
    } finally {
      harness.dispose();
    }
  });

  const definitionPokes: Array<[string, string, boolean]> = [
    ["a skill", "knowledge/research/SKILL.md", false],
    ["an agent", "knowledge/helper/AGENT.md", false],
    ["a file of an existing skill", "knowledge/research/references/sources.md", false],
    ["a flat agent under a reported root", "knowledge/agents/helper.md", true],
  ];
  for (const [kind, path, reportRoots] of definitionPokes) {
    it(`supersedes a startup listing for a poke that may change ${kind}`, async () => {
      const skill = { path: "knowledge/research/SKILL.md", version_id: "s0", content: "skill" };
      const old = { path, version_id: "old", content: "old" };
      const fresh = { path, version_id: "new", content: "new" };
      const others = path === skill.path ? [AGENT_SOURCE] : [AGENT_SOURCE, skill];
      const harness = await createHarness({ initialFiles: [...others, old] });
      try {
        const { adapter } = harness;
        if (reportRoots) {
          await adapter.getSourceSnapshotFingerprint({
            purpose: "agent-config",
            agentMarkdownPaths: ["knowledge/agents"],
            skillMarkdownPaths: [],
          });
          // A source poke forgets the roots for patching, but not for this check.
          (adapter as unknown as { clearMemoryCaches: () => void }).clearMemoryCaches();
          await adapter.refreshSourceSnapshot("after-source-poke");
        }
        const version = adapter.getSourceSnapshotVersion();
        const listing = harness.blockNextListing();
        const startup = adapter.ensureSourceSnapshotFresh("agent-source-config-start", {
          maxAgeMs: 0,
        });
        await listing.started;
        harness.setRemoteFile(path, { path, content: "new" });
        harness.setListing([...others, fresh]);
        harness.poke([path]);
        assertEquals(wholeSourceBlocked(), true);
        assertNotEquals(adapter.getSourceSnapshotVersion(), version);
        listing.release([...others, old]);
        await startup;
        assertEquals(await snapshotHasContent(harness, path, "new"), true);
      } finally {
        harness.dispose();
      }
    });
  }

  it("keeps the snapshot for plain data files next to definitions", async () => {
    const skill = { path: "knowledge/research/SKILL.md", version_id: "s0", content: "skill" };
    const harness = await createHarness({ initialFiles: [AGENT_SOURCE, note("0"), skill] });
    try {
      const { adapter } = harness;
      await adapter.getSourceSnapshotFingerprint({
        purpose: "agent-config",
        agentMarkdownPaths: ["agents"],
        skillMarkdownPaths: ["knowledge"],
      });
      const version = adapter.getSourceSnapshotVersion();
      for (
        const path of [
          NOTE_PATH,
          "knowledge/research/notes.md",
          "knowledge/other/references/sources.md",
          "evals/reports/run-1.json",
        ]
      ) {
        harness.setRemoteFile(path, { path, content: "data" });
        harness.poke([path]);
        assertEquals(wholeSourceBlocked(), false);
        await waitForPatch(harness, path, "data");
      }
      assertEquals(adapter.getSourceSnapshotVersion(), version);
      assertEquals(harness.internals.clearMemoryCalls, 0);
      assertEquals(harness.listCalls(), 1);
    } finally {
      harness.dispose();
    }
  });

  const CONFIG_PATH = "veryfront.config.ts";
  const config = (content: string) => ({ path: CONFIG_PATH, version_id: content, content });
  const reportRoots = (adapter: VeryfrontFSAdapter, agentMarkdownPaths: string[] = ["agents"]) =>
    adapter.getSourceSnapshotFingerprint({
      purpose: "agent-config",
      agentMarkdownPaths,
      skillMarkdownPaths: [],
    });

  it("supersedes a startup listing for possible agents while the roots are unknown", async () => {
    const path = "knowledge/team/helper.md";
    const files = [AGENT_SOURCE, config("unknown-roots")];
    const harness = await createHarness({ initialFiles: [...files, { path, content: "old" }] });
    try {
      const { adapter } = harness;
      const version = adapter.getSourceSnapshotVersion();
      const listing = harness.blockNextListing();
      const startup = adapter.ensureSourceSnapshotFresh("agent-source-config-start", {
        maxAgeMs: 0,
      });
      await listing.started;
      harness.setListing([...files, { path, content: "new" }]);
      harness.setRemoteFile(path, { path, content: "new" });
      harness.poke([path]);
      assertNotEquals(adapter.getSourceSnapshotVersion(), version);
      listing.release([...files, { path, content: "old" }]);
      await startup;
      assertEquals(await snapshotHasContent(harness, path, "new"), true);
    } finally {
      harness.dispose();
    }
  });

  it("patches data that cannot be an agent while the roots are unknown", async () => {
    const harness = await createHarness({
      initialFiles: [AGENT_SOURCE, note("0"), config("unknown-data")],
    });
    try {
      for (const path of ["evals/reports/run-1.json", "knowledge/churn/not an agent.md"]) {
        harness.setRemoteFile(path, { path, content: "data" });
        harness.poke([path]);
        await waitForPatch(harness, path, "data");
      }
      assertEquals(harness.internals.clearMemoryCalls, 0);
    } finally {
      harness.dispose();
    }
  });

  it("patches knowledge Markdown once any adapter reported the current roots", async () => {
    const files = [AGENT_SOURCE, note("0"), config("known-roots")];
    const runner = await createHarness({ initialFiles: files });
    const reader = await createHarness({ initialFiles: files });
    try {
      await reportRoots(runner.adapter);
      for (const harness of [runner, reader]) {
        harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: "1" });
        harness.poke([NOTE_PATH]);
        await waitForPatch(harness, NOTE_PATH, "1");
        assertEquals(harness.internals.clearMemoryCalls, 0);
      }
    } finally {
      runner.dispose();
      reader.dispose();
    }
  });

  it("treats the roots as unknown again after the configuration changed", async () => {
    const harness = await createHarness({
      initialFiles: [AGENT_SOURCE, note("0"), config("before-edit")],
    });
    try {
      const { adapter } = harness;
      await reportRoots(adapter);
      harness.setListing([AGENT_SOURCE, note("0"), config("after-edit")]);
      await adapter.refreshSourceSnapshot("config-edit");
      harness.poke([NOTE_PATH]);
      assertEquals(harness.internals.clearMemoryCalls, 1);
      await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);

      await adapter.ensureSourceSnapshotFresh("report", { maxAgeMs: 0 });
      await reportRoots(adapter, ["agents", "knowledge/agents"]);
      harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: "1" });
      harness.poke([NOTE_PATH]);
      assertEquals(harness.internals.clearMemoryCalls, 1);
      harness.poke(["knowledge/agents/helper.md"]);
      assertEquals(harness.internals.clearMemoryCalls, 2);
    } finally {
      harness.dispose();
    }
  });

  it("stays conservative when a listing cannot identify the configuration", async () => {
    const harness = await createHarness({
      initialFiles: [AGENT_SOURCE, note("0"), { path: CONFIG_PATH }],
    });
    try {
      await reportRoots(harness.adapter);
      harness.poke([NOTE_PATH]);
      assertEquals(harness.internals.clearMemoryCalls, 1);
    } finally {
      harness.dispose();
    }
  });

  const resolutions: Array<[string, string[]]> = [
    ["knowledge/fresh/created.md", [
      "knowledge/fresh/created",
      "knowledge/fresh/created.md",
      "knowledge/fresh/created.tsx",
    ]],
    ["knowledge/fresh/index.md", [
      "knowledge/fresh",
      "knowledge/fresh/index",
      "knowledge/fresh.mdx",
    ]],
    ["knowledge/my notes/created.md", ["knowledge/my notes/created"]],
  ];
  const credentials = [undefined, "first-run-token", "second-run-token"];
  for (const [path, spellings] of resolutions) {
    for (const create of [true, false]) {
      it(`drops cached answers when a poke ${create ? "creates" : "deletes"} ${path}`, async () => {
        const withFile = [AGENT_SOURCE, note("0"), { path, version_id: "c", content: "new" }];
        const withoutFile = [AGENT_SOURCE, note("0")];
        const harness = await createHarness({ initialFiles: create ? withoutFile : withFile });
        try {
          const { adapter } = harness;
          const client = (adapter as unknown as {
            client: {
              searchFiles: () => Promise<Array<{ path: string }>>;
              setRequestToken: (token: string) => void;
            };
          }).client;
          let remote: Array<{ path: string }> = create ? [] : [{ path }];
          let searches = 0;
          client.searchFiles = () => {
            searches++;
            return Promise.resolve(remote);
          };
          // Unrelated answers must survive the poke.
          const remoteBefore = remote;
          remote = [];
          assertEquals(await adapter.resolveFile("components/Missing"), null);
          remote = remoteBefore;
          const resolve = (spelling: string, token: string | undefined) =>
            token
              ? runWithRequestContext(
                { projectSlug: "test-project", token, branch: "main" },
                () => adapter.resolveFile(spelling),
              )
              : adapter.resolveFile(spelling);
          const everyAnswer = async () => {
            const answers: Array<string | null> = [];
            for (const token of credentials) {
              for (const spelling of spellings) answers.push(await resolve(spelling, token));
            }
            return answers;
          };
          const expected = (found: boolean) =>
            credentials.flatMap(() => spellings.map(() => found ? path : null));
          if (!create) {
            // Positive answers are cached when they come from the search.
            const internals = (adapter as unknown as {
              statOps: {
                cache: { set: (key: string, value: string) => void };
              };
            }).statOps;
            for (const token of credentials) {
              const store = () => {
                const scope = scopeFileOperationToRequestAuthority(
                  buildStatCacheKeyPrefix(MAIN_CONTEXT),
                );
                for (const spelling of spellings) {
                  internals.cache.set(`${scope}:resolve:${spelling}`, path);
                }
                return Promise.resolve();
              };
              if (path.includes(" ")) continue;
              if (token) {
                await runWithRequestContext(
                  { projectSlug: "test-project", token, branch: "main" },
                  store,
                );
              } else await store();
            }
          }
          await everyAnswer();
          assertEquals(await everyAnswer(), expected(!create));

          remote = create ? [{ path }] : [];
          harness.setListing(create ? withFile : withoutFile);
          harness.setRemoteFile(path, create ? { path, content: "new" } : null);
          harness.poke([path]);
          assertEquals(harness.internals.clearMemoryCalls, 0);
          await waitFor(
            async () => (await snapshotPaths(harness)).includes(path) === create,
            2_000,
          );
          await waitFor(
            () =>
              Promise.resolve(
                getPendingPathInvalidations(buildFileCacheKeyPrefix(MAIN_CONTEXT)).length === 0,
              ),
            2_000,
          );
          remote = [];
          const searchesBefore = searches;
          assertEquals(await adapter.resolveFile("components/Missing"), null);
          assertEquals(searches, searchesBefore, "unrelated answers must stay cached");
          assertEquals(await everyAnswer(), expected(create));
        } finally {
          harness.dispose();
        }
      });
    }
  }

  it("does not let a lookup in flight during a create restore not found", async () => {
    const path = "knowledge/fresh/created.md";
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      const client = (adapter as unknown as {
        client: { searchFiles: () => Promise<Array<{ path: string }>> };
      }).client;
      const started = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<Array<{ path: string }>>();
      client.searchFiles = () => {
        started.resolve();
        return reply.promise;
      };
      const lookup = adapter.resolveFile("knowledge/fresh/created");
      await started.promise;
      harness.setListing([AGENT_SOURCE, note("0"), { path, content: "new" }]);
      harness.setRemoteFile(path, { path, content: "new" });
      harness.poke([path]);
      await waitForPatch(harness, path, "new");
      await waitFor(
        () =>
          Promise.resolve(
            getPendingPathInvalidations(buildFileCacheKeyPrefix(MAIN_CONTEXT)).length === 0,
          ),
        2_000,
      );
      reply.resolve([]);
      await lookup;
      client.searchFiles = () => Promise.resolve([]);
      assertEquals(await adapter.resolveFile("knowledge/fresh/created"), path);
    } finally {
      harness.dispose();
    }
  });

  it("drops a root folder while its last file is being deleted", async () => {
    const harness = await createHarness();
    try {
      const { adapter } = harness;
      assertEquals((await adapter.readdir("")).length, 2);
      assertEquals(await adapter.exists("knowledge"), true);
      const patches = holdPatches(harness);
      harness.setListing([AGENT_SOURCE]);
      harness.poke([NOTE_PATH]);
      await patches.started(1);
      assertEquals((await adapter.readdir("")).map((entry) => entry.name), ["agents"]);
      assertEquals(await adapter.exists("knowledge"), false);
    } finally {
      harness.dispose();
    }
  });

  for (const failure of ["path", "whole source"] as const) {
    it(`releases a failed batch's ${failure} marks once when disposed`, async () => {
      const harness = await createHarness();
      const other = await createHarness();
      const source = buildFileCacheKeyPrefix(MAIN_CONTEXT);
      const releaseOther = failure === "path"
        ? addPendingPathInvalidations(source, [NOTE_PATH])
        : addOwnedPendingInvalidation(source);
      try {
        const cache = (harness.adapter as unknown as {
          cache: { deleteByPrefixAndSuffixAsync: () => Promise<number> };
        }).cache;
        let deletions = 0;
        cache.deleteByPrefixAndSuffixAsync = () => {
          deletions++;
          return Promise.reject(new Error("cache unavailable"));
        };
        harness.setRemoteFile(
          NOTE_PATH,
          failure === "path"
            ? { path: NOTE_PATH, content: "1" }
            : new Error("upstream unavailable"),
        );
        harness.poke([NOTE_PATH]);
        await waitFor(() => Promise.resolve(deletions > 0), 2_000);
        await new Promise((resolve) => setTimeout(resolve, 0));

        const blocked = () =>
          failure === "path"
            ? getPendingPathInvalidations(source).length > 0
            : wholeSourceBlocked();
        harness.dispose();
        harness.dispose();
        assertEquals(blocked(), true, "another adapter's mark must stay");
        releaseOther();
        assertEquals(blocked(), false, "the disposed adapter must hold no mark");
        assertEquals(getPendingPathInvalidations(source), []);
        assertEquals(await other.adapter.readFile(NOTE_PATH), "0");
      } finally {
        releaseOther();
        harness.dispose();
        other.dispose();
      }
    });
  }

  it("releases the marks of a batch that fails after the adapter was disposed", async () => {
    const harness = await createHarness();
    try {
      const cache = (harness.adapter as unknown as {
        cache: { deleteByPrefixAndSuffixAsync: () => Promise<number> };
      }).cache;
      const started = Promise.withResolvers<void>();
      const deletion = Promise.withResolvers<number>();
      cache.deleteByPrefixAndSuffixAsync = () => {
        started.resolve();
        return deletion.promise;
      };
      harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: "1" });
      harness.poke([NOTE_PATH]);
      await started.promise;
      harness.dispose();
      const source = buildFileCacheKeyPrefix(MAIN_CONTEXT);
      assertEquals(getPendingPathInvalidations(source), [NOTE_PATH]);
      deletion.reject(new Error("cache unavailable"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEquals(getPendingPathInvalidations(source), []);
      assertEquals(wholeSourceBlocked(), false);
    } finally {
      harness.dispose();
    }
  });

  it("blocks the whole source before clearing it when the patch fails", async () => {
    const harness = await createHarness();
    try {
      const blockedAtClear: boolean[] = [];
      const internals = harness.adapter as unknown as { clearMemoryCaches: () => void };
      const clearMemoryCaches = internals.clearMemoryCaches;
      internals.clearMemoryCaches = () => {
        blockedAtClear.push(wholeSourceBlocked());
        clearMemoryCaches();
      };
      harness.setRemoteFile(NOTE_PATH, new Error("upstream unavailable"));
      const listing = harness.blockNextListing();
      harness.poke([NOTE_PATH]);
      assertEquals(wholeSourceBlocked(), false);

      await listing.started;
      assertEquals(blockedAtClear, [true]);
      assertEquals(wholeSourceBlocked(), true);
      listing.release([AGENT_SOURCE, note("1")]);
      await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);
      assertEquals(await harness.adapter.readFile(NOTE_PATH), "1");
    } finally {
      harness.dispose();
    }
  });

  it("keeps a failed patch from releasing a newer source poke", async () => {
    const harness = await createHarness();
    try {
      const patches = holdPatches(harness);
      harness.poke([NOTE_PATH]);
      await patches.started(1);
      const listing = harness.blockNextListing();
      harness.poke([AGENT_SOURCE.path]);
      for (const { reply } of patches.held) reply.reject(new Error("upstream unavailable"));

      // The failed patch re-lists first; hold the source poke's own listing.
      await listing.started;
      const second = harness.blockNextListing();
      listing.release([AGENT_SOURCE, note("0")]);
      await second.started;
      assertEquals(wholeSourceBlocked(), true);
      second.release([AGENT_SOURCE, note("0")]);
      await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);
    } finally {
      harness.dispose();
    }
  });

  it("blocks the whole source for data and source pokes in either order", async () => {
    const batches: string[][][] = [
      [[NOTE_PATH, AGENT_SOURCE.path]],
      [[NOTE_PATH], [AGENT_SOURCE.path]],
      [[AGENT_SOURCE.path], [NOTE_PATH]],
    ];
    for (const batch of batches) {
      const harness = await createHarness();
      try {
        const patches = holdPatches(harness);
        const listing = harness.blockNextListing();
        for (const paths of batch) harness.poke(paths);
        assertEquals(wholeSourceBlocked(), true);
        await listing.started;
        assertEquals(wholeSourceBlocked(), true);
        listing.release([AGENT_SOURCE, note("1")]);
        await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);
        assertEquals(await harness.adapter.readFile(NOTE_PATH), "1");
        assertEquals(patches.contentReads, [], "the finished batch must release the named file");
      } finally {
        harness.dispose();
      }
    }
  });

  it("holds a path until every adapter that marked it has released its own mark", async () => {
    const first = await createHarness();
    const second = await createHarness();
    const third = await createHarness();
    try {
      const firstPatches = holdPatches(first);
      const secondPatches = holdPatches(second);
      const thirdPatches = holdPatches(third);
      for (const harness of [first, second, third]) harness.poke([NOTE_PATH]);
      await firstPatches.started(1);
      await secondPatches.started(1);

      firstPatches.releaseAll("patched");
      await waitForPatch(first, NOTE_PATH, "patched");
      assertEquals(await first.adapter.readFile(NOTE_PATH), `api:${NOTE_PATH}`);
      thirdPatches.releaseAll("patched");
      third.dispose();
      assertEquals(await first.adapter.readFile(NOTE_PATH), `api:${NOTE_PATH}`);
      assertEquals(await second.adapter.readFile(AGENT_SOURCE.path), AGENT_SOURCE.content);

      secondPatches.releaseAll("patched");
      await waitFor(async () => await first.adapter.readFile(NOTE_PATH) === "patched", 2_000);
      assertEquals(await second.adapter.readFile(NOTE_PATH), "patched");
    } finally {
      first.dispose();
      second.dispose();
      third.dispose();
    }
  });

  it("releases a data poke that never ran when the adapter is disposed", async () => {
    const writer = await createHarness();
    const reader = await createHarness();
    try {
      const patches = holdPatches(reader);
      writer.poke([NOTE_PATH]);
      assertEquals(await reader.adapter.readFile(NOTE_PATH), `api:${NOTE_PATH}`);
      writer.dispose();
      assertEquals(await reader.adapter.readFile(NOTE_PATH), "0");
      assertEquals(patches.contentReads.length, 1);
    } finally {
      writer.dispose();
      reader.dispose();
    }
  });

  it("keeps the named file blocked after its invalidation fails", async () => {
    const harness = await createHarness();
    try {
      const patches = holdPatches(harness);
      const cache = (harness.adapter as unknown as {
        cache: { deleteByPrefixAndSuffixAsync: () => Promise<number> };
      }).cache;
      let deletions = 0;
      cache.deleteByPrefixAndSuffixAsync = () => {
        deletions++;
        return Promise.reject(new Error("cache unavailable"));
      };
      harness.poke([NOTE_PATH]);
      await patches.started(1);
      patches.releaseAll("patched");
      await waitFor(() => Promise.resolve(deletions > 0), 2_000);
      await new Promise((resolve) => setTimeout(resolve, 0));

      assertEquals(await harness.adapter.readFile(NOTE_PATH), `api:${NOTE_PATH}`);
      assertEquals(await harness.adapter.readFile(AGENT_SOURCE.path), AGENT_SOURCE.content);
      assertEquals(wholeSourceBlocked(), false);
    } finally {
      harness.dispose();
    }
  });

  it("recovers without another poke when deleting the cached listings fails once", async () => {
    const harness = await createHarness();
    try {
      const cache = (harness.adapter as unknown as {
        cache: { deleteAsync: (key: string) => Promise<boolean> };
      }).cache;
      const deleteAsync = cache.deleteAsync.bind(cache);
      let failures = 0;
      cache.deleteAsync = (key) =>
        failures++ === 0 ? Promise.reject(new Error("cache unavailable")) : deleteAsync(key);
      harness.setListing([AGENT_SOURCE, note("1")]);
      harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: "1" });
      harness.poke([NOTE_PATH]);
      await waitFor(() => Promise.resolve(failures > 0 && harness.listCalls() === 2), 2_000);
      await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);
      assertEquals(await harness.adapter.readFile(NOTE_PATH), "1");
    } finally {
      harness.dispose();
    }
  });

  const recoveries: Array<[string, (harness: AdapterHarness) => void]> = [
    ["data", (harness) => harness.poke(["knowledge/churn/later.md"])],
    ["source", (harness) => harness.poke([AGENT_SOURCE.path])],
    ["full", (harness) => harness.poke([])],
  ];
  for (const [kind, recover] of recoveries) {
    it(`releases a failed fallback's marks after a later ${kind} poke succeeds`, async () => {
      const harness = await createHarness();
      const reader = await createHarness();
      try {
        const readerPatches = holdPatches(reader);
        const cache = (harness.adapter as unknown as {
          cache: { deleteByPrefixAsync: (prefix: string) => Promise<number> };
        }).cache;
        const deleteByPrefixAsync = cache.deleteByPrefixAsync.bind(cache);
        let failures = 0;
        cache.deleteByPrefixAsync = (prefix) =>
          prefix === "files:branch:" && failures++ === 0
            ? Promise.reject(new Error("cache unavailable"))
            : deleteByPrefixAsync(prefix);
        harness.setRemoteFile(NOTE_PATH, new Error("upstream unavailable"));
        harness.poke([NOTE_PATH]);
        await waitFor(() => Promise.resolve(failures > 0), 2_000);
        await new Promise((resolve) => setTimeout(resolve, 0));
        assertEquals(wholeSourceBlocked(), true, "a failed fallback must fail closed");

        harness.setListing([AGENT_SOURCE, note("1")]);
        recover(harness);
        await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);
        assertEquals(await reader.adapter.readFile(NOTE_PATH), "0");
        assertEquals(readerPatches.contentReads, [], "the failed file must be released too");
      } finally {
        harness.dispose();
        reader.dispose();
      }
    });
  }

  it("retries a batch that failed while a later one was running", async () => {
    let evictions = 0;
    const harness = await createHarness({ onEvict: () => evictions++ });
    try {
      const patches = holdPatches(harness);
      const first = "knowledge/churn/first.md";
      harness.poke([first]);
      await patches.started(1);
      const listing = harness.blockNextListing();
      harness.poke([AGENT_SOURCE.path]);
      await listing.started;

      const cache = (harness.adapter as unknown as {
        cache: { deleteByPrefixAsync: (prefix: string) => Promise<number> };
      }).cache;
      const deleteByPrefixAsync = cache.deleteByPrefixAsync.bind(cache);
      let failures = 0;
      cache.deleteByPrefixAsync = (prefix) =>
        prefix === "files:branch:" && failures++ === 0
          ? Promise.reject(new Error("cache unavailable"))
          : deleteByPrefixAsync(prefix);
      for (const { reply } of patches.held) reply.reject(new Error("upstream unavailable"));
      await waitFor(() => Promise.resolve(failures > 0), 2_000);
      await new Promise((resolve) => setTimeout(resolve, 0));

      listing.release([AGENT_SOURCE, note("1")]);
      await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);
      assertEquals(failures, 2, "the failed batch must run again");
      await waitFor(() => Promise.resolve(evictions === 1), 2_000);
    } finally {
      harness.dispose();
    }
  });

  it("retries a batch that failed after a later one had already finished", async () => {
    let evictions = 0;
    const harness = await createHarness({ onEvict: () => evictions++ });
    try {
      const patches = holdPatches(harness);
      harness.poke(["knowledge/churn/first.md"]);
      await patches.started(1);
      const listing = harness.blockNextListing();
      harness.poke([AGENT_SOURCE.path]);
      await listing.started;
      listing.release([AGENT_SOURCE, note("1")]);
      // The later source poke finishes before the first batch fails.
      await waitFor(() => Promise.resolve(evictions === 1), 2_000);

      const cache = (harness.adapter as unknown as {
        cache: { deleteByPrefixAsync: (prefix: string) => Promise<number> };
      }).cache;
      const deleteByPrefixAsync = cache.deleteByPrefixAsync.bind(cache);
      let failures = 0;
      cache.deleteByPrefixAsync = (prefix) =>
        prefix === "files:branch:" && failures++ === 0
          ? Promise.reject(new Error("cache unavailable"))
          : deleteByPrefixAsync(prefix);
      for (const { reply } of patches.held) reply.reject(new Error("upstream unavailable"));
      await waitFor(() => Promise.resolve(failures > 0), 2_000);

      await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);
      assertEquals(failures, 2, "the failed batch must run again without another poke");
    } finally {
      harness.dispose();
    }
  });

  /** Make the next deletion of the harness source's cached files fail once. */
  function failNextSourceDeletion(harness: AdapterHarness): () => number {
    const cache = (harness.adapter as unknown as {
      cache: {
        deleteByPrefixAsync: (prefix: string) => Promise<number>;
        deleteByPrefixAndSuffixAsync: (prefix: string, suffix: string) => Promise<number>;
      };
    }).cache;
    const deleteByPrefixAsync = cache.deleteByPrefixAsync.bind(cache);
    const deleteByPrefixAndSuffixAsync = cache.deleteByPrefixAndSuffixAsync.bind(cache);
    const source = buildFileCacheKeyPrefix(MAIN_CONTEXT);
    let failures = 0;
    const failOnce = (prefix: string) => {
      if (failures > 0 || !prefix.startsWith(source)) return false;
      failures++;
      return true;
    };
    const unavailable = () => Promise.reject(new Error("cache unavailable"));
    cache.deleteByPrefixAsync = (prefix) =>
      failOnce(prefix) ? unavailable() : deleteByPrefixAsync(prefix);
    cache.deleteByPrefixAndSuffixAsync = (prefix, suffix) =>
      failOnce(prefix) ? unavailable() : deleteByPrefixAndSuffixAsync(prefix, suffix);
    return () => failures;
  }

  it("lets a later data poke recover a failed full invalidation", async () => {
    const harness = await createHarness();
    try {
      const failures = failNextSourceDeletion(harness);
      harness.poke([]);
      await waitFor(() => Promise.resolve(failures() > 0), 2_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assertEquals(wholeSourceBlocked(), true, "a failed full invalidation must stay marked");

      // A request lists the source again, so the data poke can be patched in.
      await harness.adapter.refreshSourceSnapshot("request");
      const clears = harness.internals.clearMemoryCalls;
      harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: "1" });
      harness.poke([NOTE_PATH]);
      assertEquals(harness.internals.clearMemoryCalls, clears, "the data poke must be patchable");
      await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);
      assertEquals(failures(), 1);
    } finally {
      harness.dispose();
    }
  });

  it("lets a later data poke recover a failed source poke", async () => {
    const harness = await createHarness();
    try {
      const failures = failNextSourceDeletion(harness);
      harness.poke([AGENT_SOURCE.path]);
      await waitFor(() => Promise.resolve(failures() > 0), 2_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assertEquals(wholeSourceBlocked(), true, "a failed source poke must stay marked");

      // A request lists the source again, so the data poke can be patched in.
      await harness.adapter.refreshSourceSnapshot("request");
      const clears = harness.internals.clearMemoryCalls;
      harness.setRemoteFile(NOTE_PATH, { path: NOTE_PATH, content: "1" });
      harness.poke([NOTE_PATH]);
      assertEquals(harness.internals.clearMemoryCalls, clears, "the data poke must be patchable");
      await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);
    } finally {
      harness.dispose();
    }
  });

  it("marks the source again after the stale cleanup dropped a failed poke's mark", async () => {
    const harness = await createHarness();
    try {
      const failures = failNextSourceDeletion(harness);
      harness.poke([]);
      await waitFor(() => Promise.resolve(failures() > 0), 2_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      // What the stale cleanup does to a mark older than its threshold.
      clearAllPendingInvalidations();
      assertEquals(wholeSourceBlocked(), false);

      const listing = harness.blockNextListing();
      harness.poke([AGENT_SOURCE.path]);
      assertEquals(wholeSourceBlocked(), true, "a new source poke must mark the source");
      await listing.started;
      listing.release([AGENT_SOURCE, note("0")]);
      await waitFor(() => Promise.resolve(!wholeSourceBlocked()), 2_000);
    } finally {
      harness.dispose();
    }
  });

  it("never releases a newer mark after the stale cleanup dropped its own", () => {
    const prefix = "file:branch:owned-mark:main:";
    const release = addOwnedPendingInvalidation(prefix);
    clearAllPendingInvalidations();
    addPendingInvalidation(prefix);
    release();
    assertEquals(isPrefixBeingInvalidated(prefix), true);
  });
});
