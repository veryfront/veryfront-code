import "#veryfront/schemas/_test-setup.ts";
import { resetSourceContentStore } from "./source-content-store.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { VeryfrontFSAdapter } from "./adapter.ts";
import {
  buildFileCacheKeyPrefix,
  buildFileListCacheKey,
  buildStatCacheKeyPrefix,
} from "./cache-keys.ts";
import { addPendingInvalidation, removePendingInvalidation } from "./invalidation-state.ts";
import { createAdapter, getAdapterTestTransport, waitFor } from "./adapter.test-helpers.ts";
import { getCurrentRequestContext, runWithRequestContext } from "./request-context.ts";

interface StubFile {
  path: string;
  content: string;
}

interface ClientCallCounts {
  listAllFiles: number;
  getFileContent: number;
  listFiles: number;
  /**
   * Every request that hits `GET /projects/{slug}/files` -- the full listing
   * (`listAllFiles`) and each pattern probe (`listFiles`) alike. This is the
   * number the production trace counts, so it is the number a render budget
   * has to be expressed in.
   */
  listingRequests: number;
}

/**
 * Wires the adapter's API client so every network operation is counted.
 * `files` is mutable: tests can edit entries to simulate draft updates.
 */
function stubClient(
  adapter: VeryfrontFSAdapter,
  files: StubFile[],
): ClientCallCounts {
  const counts: ClientCallCounts = {
    listAllFiles: 0,
    getFileContent: 0,
    listFiles: 0,
    listingRequests: 0,
  };

  const client = adapter.getClient() as unknown as {
    listAllFiles: () => Promise<Array<{ path: string; content?: string }>>;
    getFileContent: (path: string) => Promise<string>;
    getFileContentBytesWithinLimit: (path: string) => Promise<Uint8Array>;
    listFiles: (options?: { pattern?: string }) => Promise<{ files: Array<{ path: string }> }>;
  };

  client.listAllFiles = () => {
    counts.listAllFiles++;
    counts.listingRequests++;
    return Promise.resolve(files.map((file) => ({ ...file })));
  };
  client.getFileContent = (path: string) => {
    counts.getFileContent++;
    const file = files.find((candidate) => candidate.path === path);
    if (!file) return Promise.reject(new Error(`404 Not Found: ${path}`));
    return Promise.resolve(file.content);
  };
  client.getFileContentBytesWithinLimit = (path: string) => {
    counts.getFileContent++;
    const file = files.find((candidate) => candidate.path === path);
    if (!file) return Promise.reject(new Error(`404 Not Found: ${path}`));
    return Promise.resolve(new TextEncoder().encode(file.content));
  };
  client.listFiles = (options?: { pattern?: string }) => {
    counts.listFiles++;
    counts.listingRequests++;
    const pattern = options?.pattern;
    if (!pattern) return Promise.resolve({ files: files.map((file) => ({ ...file })) });
    const matcher = new RegExp(
      `^${
        pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")
      }$`,
    );
    return Promise.resolve({
      files: files.filter((file) => matcher.test(file.path)).map((file) => ({ ...file })),
    });
  };

  return counts;
}

/**
 * @param recoverableSnapshot Give the client a project id so the adapter's
 * branch-miss snapshot recovery can actually run. Production previews always
 * have one, so leaving it off hides every listing refetch that recovery costs.
 */
const draftCounts = new WeakMap<VeryfrontFSAdapter, ClientCallCounts>();
async function createDraftAdapter(
  files: StubFile[],
  cacheEnabled = true,
  recoverableSnapshot = false,
): Promise<{
  adapter: VeryfrontFSAdapter;
  counts: ClientCallCounts;
}> {
  const adapter = createAdapter({
    veryfront: {
      apiBaseUrl: "https://api.example.com",
      apiToken: "test-token",
      projectSlug: "test-project",
      cache: { enabled: cacheEnabled },
    },
  });
  const counts = stubClient(adapter, files);

  if (recoverableSnapshot) {
    (adapter.getClient() as unknown as { getProjectId: () => string }).getProjectId = () =>
      "project-123";
  }

  adapter.setContentContext({
    sourceType: "branch",
    projectSlug: "test-project",
    branch: "main",
  });
  const client = adapter.getClient() as unknown as {
    initialize: () => Promise<void>;
    getProjectSlug: () => string;
    getProjectId: () => string | undefined;
    getCachedProject: () => { provider: string; layout: string };
  };
  client.initialize = () => Promise.resolve();
  client.getProjectSlug = () => "test-project";
  client.getProjectId = () => "project-123";
  client.getCachedProject = () => ({ provider: "veryfront", layout: "default" });
  await adapter.initialize();
  const internalCache = adapter as unknown as {
    clearMemoryCaches: () => void;
    cache: { clear: () => void };
  };
  internalCache.clearMemoryCaches();
  internalCache.cache.clear();
  resetSourceContentStore();
  if (!recoverableSnapshot) client.getProjectId = () => undefined;
  counts.listAllFiles =
    counts.listingRequests =
    counts.listFiles =
    counts.getFileContent =
      0;
  draftCounts.set(adapter, counts);

  return { adapter, counts };
}

const pokeListingStates = new WeakMap<VeryfrontFSAdapter, {
  original: () => Promise<Array<{ path: string; content?: string }>>;
  active: number;
}>();

async function pokeSourceSnapshot(
  adapter: VeryfrontFSAdapter,
  _cacheKey: string,
  files: Array<{ path: string; content?: string }>,
): Promise<number> {
  const socket = getAdapterTestTransport(adapter).sockets.at(-1)!;
  const client = adapter.getClient() as unknown as {
    listAllFiles: () => Promise<Array<{ path: string; content?: string }>>;
  };
  const state = pokeListingStates.get(adapter) ?? { original: client.listAllFiles, active: 0 };
  state.active++;
  pokeListingStates.set(adapter, state);
  const acknowledgements = socket.sentMessages.length + state.active;
  client.listAllFiles = () => {
    const counts = draftCounts.get(adapter);
    if (counts) {
      counts.listAllFiles++;
      counts.listingRequests++;
    }
    return Promise.resolve(files);
  };
  try {
    getAdapterTestTransport(adapter).poke({
      branchName: adapter.getContentContext()?.branch ?? "main",
      changedPaths: files.map((file) => file.path),
    });
    await waitFor(() => Promise.resolve(socket.sentMessages.length >= acknowledgements), 3000);
    return adapter.getSourceSnapshotVersion();
  } finally {
    state.active--;
    if (state.active === 0) {
      client.listAllFiles = state.original;
      pokeListingStates.delete(adapter);
    }
  }
}

/**
 * A release adapter shared by several credentials, as a proxy adapter is.
 * `listPublishedFiles` counts listings per request credential and can be held
 * open, so a test can land an invalidation while a refresh is in flight.
 */
async function createPublishedAdapter(files: StubFile[]): Promise<{
  adapter: VeryfrontFSAdapter;
  listings: Map<string, number>;
  holdNextListing: () => { started: Promise<void>; release: () => void };
}> {
  const adapter = createAdapter({
    veryfront: {
      apiBaseUrl: "https://api.example.com",
      apiToken: "test-token",
      projectSlug: "test-project",
      cache: { enabled: true },
    },
  });
  const listings = new Map<string, number>();
  let held: { started: () => void; gate: Promise<void> } | null = null;
  const client = adapter.getClient() as unknown as {
    initialize: () => Promise<void>;
    getProjectSlug: () => string;
    getProjectId: () => string | undefined;
    getCachedProject: () => { provider: string; layout: string };
    listPublishedFiles: () => Promise<Array<{ path: string; content?: string }>>;
    searchFiles: () => Promise<Array<{ path: string }>>;
  };
  client.initialize = () => Promise.resolve();
  client.getProjectSlug = () => "test-project";
  client.getProjectId = () => "project-123";
  client.getCachedProject = () => ({ provider: "veryfront", layout: "default" });
  client.searchFiles = () => Promise.reject(new Error("a listing must answer, not a search"));
  client.listPublishedFiles = async () => {
    const token = getCurrentRequestContext()?.token ?? "";
    listings.set(token, (listings.get(token) ?? 0) + 1);
    const snapshot = files.map((file) => ({ ...file }));
    const hold = held;
    held = null;
    if (hold) {
      hold.started();
      await hold.gate;
    }
    return snapshot;
  };
  adapter.setContentContext({
    sourceType: "release",
    projectSlug: "test-project",
    releaseId: "release-1",
  });
  await adapter.initialize();
  const internals = adapter as unknown as {
    clearMemoryCaches: () => void;
    cache: { clear: () => void };
  };
  internals.clearMemoryCaches();
  internals.cache.clear();
  resetSourceContentStore();
  listings.clear();
  return {
    adapter,
    listings,
    holdNextListing: () => {
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      held = { started: started.resolve, gate: gate.promise };
      return { started: started.promise, release: () => gate.resolve() };
    },
  };
}

function asCredential<T>(token: string, fn: () => Promise<T>): Promise<T> {
  return runWithRequestContext(
    { projectSlug: "test-project", projectId: "project-123", token, releaseId: "release-1" },
    fn,
  );
}

interface PublicationInternals {
  getCurrentFileListCacheKey: () => string | undefined;
  cache: {
    getAsync: (key: string) => Promise<StubFile[] | undefined>;
    setAsync: (key: string, value: unknown) => Promise<void>;
  };
  statOps: {
    contextProvider: {
      getContentContext: () => unknown;
      beginVerifiedFileList: (context: unknown) => object | undefined;
      publishVerifiedFileList: (ticket: object, files: StubFile[]) => Promise<boolean>;
    };
  };
}

async function readsAs(
  adapter: VeryfrontFSAdapter,
  token: string,
  path: string,
): Promise<string | undefined> {
  try {
    return await asCredential(token, () => adapter.readTextFile(path));
  } catch {
    return undefined;
  }
}

async function listsAs(
  adapter: VeryfrontFSAdapter,
  token: string,
  dir: string,
): Promise<string[]> {
  const entries = await asCredential(token, () => adapter.readdir(dir));
  return entries.map((entry) => entry.name).sort();
}

describe("published listing refresh", () => {
  it("serves a refreshed listing to its own credential's reads and directories, never to another's", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'index';" },
      { path: "components/Old.tsx", content: "export const Old = 1;" },
    ];
    const { adapter, listings } = await createPublishedAdapter(files);

    // Both credentials list the release before the late file appears.
    for (const token of ["credential-a", "credential-b"]) {
      assertEquals(await asCredential(token, () => adapter.exists("pages/index.tsx")), true);
      assertEquals(await listsAs(adapter, token, "components"), ["Old.tsx"]);
    }
    assertEquals(listings.get("credential-a"), 1);
    assertEquals(listings.get("credential-b"), 1);

    files.push({ path: "components/Late.tsx", content: "export const Late = 1;" });

    // Credential A's index was rebuilt from its cached listing, which carries
    // no verified time, so its first absent probe refreshes once.
    assertEquals(
      await asCredential("credential-a", () => adapter.exists("components/Late.tsx")),
      true,
    );
    assertEquals(listings.get("credential-a"), 2, "one verified refresh for credential A");
    assertEquals(
      await asCredential("credential-a", () => adapter.resolveFile("components/Late")),
      "components/Late.tsx",
    );
    assertEquals(
      await readsAs(adapter, "credential-a", "components/Late.tsx"),
      "export const Late = 1;",
      "the refreshing credential's reads must see the file its refresh found",
    );
    assertEquals(
      await listsAs(adapter, "credential-a", "components"),
      ["Late.tsx", "Old.tsx"],
      "the refreshing credential's directory listing must see the refreshed listing",
    );

    // Credential B has not refreshed: A's listing must not answer B's reads.
    assertEquals(
      await readsAs(adapter, "credential-b", "components/Late.tsx"),
      undefined,
      "another credential must not read from this credential's refresh",
    );
    assertEquals(await listsAs(adapter, "credential-b", "components"), ["Old.tsx"]);
    assertEquals(listings.get("credential-b"), 1, "B has not listed again yet");

    // B's own refresh makes it visible to B.
    assertEquals(
      await asCredential("credential-b", () => adapter.exists("components/Late.tsx")),
      true,
    );
    assertEquals(listings.get("credential-b"), 2, "one verified refresh for credential B");
    assertEquals(
      await readsAs(adapter, "credential-b", "components/Late.tsx"),
      "export const Late = 1;",
    );
    assertEquals(await listsAs(adapter, "credential-b", "components"), ["Late.tsx", "Old.tsx"]);

    // Switching back to A must not restore A's pre-refresh listing anywhere.
    assertEquals(
      await asCredential("credential-a", () => adapter.exists("components/Late.tsx")),
      true,
    );
    assertEquals(
      await readsAs(adapter, "credential-a", "components/Late.tsx"),
      "export const Late = 1;",
    );
    assertEquals(await listsAs(adapter, "credential-a", "components"), ["Late.tsx", "Old.tsx"]);
    assertEquals(
      await asCredential("credential-a", () => adapter.exists("components/Missing.tsx")),
      false,
    );
    assertEquals(listings.get("credential-a"), 2, "still one listing per credential per window");
    assertEquals(listings.get("credential-b"), 2);
  });

  for (
    const [superseder, supersede] of [
      ["a poke clears memory", (adapter: VeryfrontFSAdapter) => {
        (adapter as unknown as { clearMemoryCaches: () => void }).clearMemoryCaches();
      }],
      ["the adapter token changes", (adapter: VeryfrontFSAdapter) => {
        adapter.setRequestToken("rotated-token");
      }],
    ] as const
  ) {
    it(`does not publish a refreshed listing when ${superseder} during its cache write`, async () => {
      const files: StubFile[] = [{ path: "pages/index.tsx", content: "export default 'v1';" }];
      const { adapter } = await createPublishedAdapter(files);
      assertEquals(
        await asCredential("credential-a", () => adapter.exists("pages/index.tsx")),
        true,
      );
      const internals = adapter as unknown as PublicationInternals;
      const provider = internals.statOps.contextProvider;
      const setAsync = internals.cache.setAsync.bind(internals.cache);
      const writeStarted = Promise.withResolvers<void>();
      const releaseWrite = Promise.withResolvers<void>();
      internals.cache.setAsync = async (key, value) => {
        writeStarted.resolve();
        await releaseWrite.promise;
        await setAsync(key, value);
      };

      const refreshed = [...files, {
        path: "components/Late.tsx",
        content: "export const Late = 1;",
      }];
      const published = asCredential("credential-a", () => {
        const ticket = provider.beginVerifiedFileList(provider.getContentContext());
        return provider.publishVerifiedFileList(ticket!, refreshed);
      });
      await writeStarted.promise;
      files[0] = { path: "pages/index.tsx", content: "export default 'v2';" };
      supersede(adapter);
      releaseWrite.resolve();
      assertEquals(await published, false, "a listing superseded during its write is withdrawn");
      internals.cache.setAsync = setAsync;

      const keyA = await asCredential(
        "credential-a",
        () => Promise.resolve(internals.getCurrentFileListCacheKey()!),
      );
      assertEquals(await internals.cache.getAsync(keyA), undefined, "the landed write is removed");
      assertEquals(
        await readsAs(adapter, "credential-a", "pages/index.tsx"),
        "export default 'v2';",
        "a listing superseded during its write must not answer later reads",
      );
    });
  }

  it("does not let an older listing read overwrite a published refresh", async () => {
    const files: StubFile[] = [{ path: "pages/index.tsx", content: "export default 1;" }];
    const { adapter, holdNextListing } = await createPublishedAdapter(files);
    assertEquals(await asCredential("credential-a", () => adapter.exists("pages/index.tsx")), true);
    assertEquals(await asCredential("credential-b", () => adapter.exists("pages/index.tsx")), true);

    // A source refresh for A lists the release before the late file exists...
    const held = holdNextListing();
    const olderRead = asCredential("credential-a", () => adapter.refreshSourceSnapshot("older"));
    await held.started;
    files.push({ path: "components/Late.tsx", content: "export const Late = 1;" });

    // ...and A's stat refresh, started later, publishes the newer listing first.
    assertEquals(
      await asCredential("credential-a", () => adapter.exists("components/Late.tsx")),
      true,
    );
    assertEquals(
      await readsAs(adapter, "credential-a", "components/Late.tsx"),
      "export const Late = 1;",
    );

    held.release();
    await olderRead;
    assertEquals(
      await readsAs(adapter, "credential-a", "components/Late.tsx"),
      "export const Late = 1;",
      "the older listing must stand down rather than replace the published one",
    );
    assertEquals(await listsAs(adapter, "credential-a", "components"), ["Late.tsx"]);
  });

  it("publishes a forced listing only for the credential that read it, once", async () => {
    const files: StubFile[] = [{ path: "pages/index.tsx", content: "export default 1;" }];
    const { adapter } = await createPublishedAdapter(files);
    const internals = adapter as unknown as PublicationInternals;
    const provider = internals.statOps.contextProvider;
    const refreshed = [...files, {
      path: "components/Late.tsx",
      content: "export const Late = 1;",
    }];
    const ticket = await asCredential(
      "credential-a",
      () => Promise.resolve(provider.beginVerifiedFileList(provider.getContentContext())),
    );
    assertEquals(typeof ticket, "object");

    assertEquals(
      await asCredential(
        "credential-b",
        () => provider.publishVerifiedFileList(ticket!, refreshed),
      ),
      false,
      "a listing read under credential A must never become credential B's",
    );
    const keyB = await asCredential(
      "credential-b",
      () => Promise.resolve(internals.getCurrentFileListCacheKey()!),
    );
    assertEquals(await internals.cache.getAsync(keyB), undefined);
    assertEquals(
      await asCredential(
        "credential-a",
        () => provider.publishVerifiedFileList(ticket!, refreshed),
      ),
      false,
      "a ticket is spent by its first publish attempt",
    );
    assertEquals(
      await asCredential("credential-a", () => provider.publishVerifiedFileList({}, refreshed)),
      false,
      "a ticket this adapter did not issue publishes nothing",
    );
  });
});

describe("file list fan-out", () => {
  it("reuses the listing fetched during initialization when cache storage retains nothing", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'initialized';" },
    ];
    const adapter = createAdapter({
      veryfront: {
        apiBaseUrl: "https://api.example.com",
        apiToken: "test-token",
        projectSlug: "test-project",
        cache: { enabled: false },
      },
    });
    const counts = stubClient(adapter, files);
    const internals = adapter as unknown as {
      client: {
        initialize: () => Promise<void>;
        getProjectSlug: () => string;
        getProjectId: () => string;
        getCachedProject: () => { provider: string; layout: string };
      };
    };
    internals.client.initialize = () => Promise.resolve();
    internals.client.getProjectSlug = () => "test-project";
    internals.client.getProjectId = () => "project-123";
    internals.client.getCachedProject = () => ({ provider: "veryfront", layout: "default" });

    adapter.setContentContext({
      sourceType: "branch",
      projectSlug: "test-project",
      branch: "main",
    });

    await adapter.initialize();
    assertEquals(counts.listAllFiles, 1, "initialization must fetch the listing once");

    assertEquals(await adapter.readTextFile("pages/index.tsx"), "export default 'initialized';");
    assertEquals(
      counts.listAllFiles,
      1,
      "the first read after initialization must reuse the fetched listing",
    );
    assertEquals(counts.getFileContent, 0, "the initialized listing must answer the read");
  });

  it("serves N draft module reads from one listing fetch instead of per-file probes", async () => {
    const moduleCount = 8;
    const files: StubFile[] = Array.from({ length: moduleCount }, (_, index) => ({
      path: `components/mod${index}.tsx`,
      content: `export const mod${index} = ${index};`,
    }));
    const { adapter, counts } = await createDraftAdapter(files);

    const contents = await Promise.all(
      files.map((file) => adapter.readTextFile(file.path)),
    );

    assertEquals(
      contents,
      files.map((file) => file.content),
      "every module must be served with its draft content",
    );
    assertEquals(
      counts.listAllFiles,
      1,
      "an SSR render with a cold file-list cache must fetch the listing exactly once",
    );
    assertEquals(
      counts.getFileContent,
      0,
      "module reads must come from the single listing fetch, not per-file API probes",
    );
    assertEquals(
      counts.listFiles,
      0,
      "module resolution must not issue per-extension pattern searches",
    );
  });

  it("resolves extensionless module paths via the listing without pattern searches", async () => {
    const files: StubFile[] = [
      { path: "app/layout.tsx", content: "export default function Layout() {}" },
      { path: "components/app.tsx", content: "export const app = 1;" },
    ];
    const { adapter, counts } = await createDraftAdapter(files);

    const resolvedLayout = await adapter.resolveFile("app/layout");
    const resolvedComponent = await adapter.resolveFile("components/app");

    assertEquals(resolvedLayout, "app/layout.tsx", "layout must resolve from the listing");
    assertEquals(
      resolvedComponent,
      "components/app.tsx",
      "component must resolve from the listing",
    );
    assertEquals(
      counts.listFiles,
      0,
      "extension resolution must not fan out into per-pattern API searches",
    );
    assertEquals(
      counts.listAllFiles,
      1,
      "extension resolution must reuse the single listing fetch",
    );
  });

  it("reuses an authoritative empty listing across sequential resolutions", async () => {
    const { adapter, counts } = await createDraftAdapter([], false);

    assertEquals(await adapter.resolveFile("components/missing-one"), null);
    assertEquals(await adapter.resolveFile("components/missing-two"), null);

    assertEquals(
      counts.listAllFiles,
      1,
      "an empty branch listing must be fetched only once",
    );
    assertEquals(
      counts.listFiles,
      0,
      "an authoritative empty listing must not fall back to per-extension searches",
    );
  });

  it("still serves fresh draft content after a file update poke", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'v1';" },
    ];
    const { adapter, counts } = await createDraftAdapter(files);

    const first = await adapter.readTextFile("pages/index.tsx");
    assertEquals(first, "export default 'v1';", "first read must see the initial draft");

    // Simulate an edit: the API now returns new content, and the WebSocket
    // poke replaces the source snapshot exactly as websocket-manager does.
    files[0] = { path: "pages/index.tsx", content: "export default 'v2';" };
    const context = adapter.getContentContext();
    if (!context) throw new Error("content context required");
    await pokeSourceSnapshot(
      adapter,
      buildFileListCacheKey(context),
      files.map((file) => ({ ...file })),
    );

    const second = await adapter.readTextFile("pages/index.tsx");
    assertEquals(
      second,
      "export default 'v2';",
      "an edited draft file must invalidate any file-list caching",
    );
    assertEquals(
      counts.getFileContent,
      0,
      "updated content must be served from the poked snapshot without per-file probes",
    );
  });

  it("fetches a fresh listing when the cached one is cleared by an invalidation", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'v1';" },
    ];
    const { adapter, counts } = await createDraftAdapter(files);

    const first = await adapter.readTextFile("pages/index.tsx");
    assertEquals(first, "export default 'v1';", "first read must see the initial draft");
    assertEquals(counts.listAllFiles, 1, "first read warms the listing once");

    // Drive the real invalidation path that clears caches without replacing the
    // snapshot (a poke that could not fetch files inline).
    files[0] = { path: "pages/index.tsx", content: "export default 'v2';" };
    const context = adapter.getContentContext();
    if (!context) throw new Error("content context required");
    const internals = adapter as unknown as {
      cache: { delete: (key: string) => void };
      clearMemoryCaches: () => void;
    };
    internals.cache.delete(buildFileListCacheKey(context));
    internals.clearMemoryCaches();

    const second = await adapter.readTextFile("pages/index.tsx");
    assertEquals(
      second,
      "export default 'v2';",
      "a cleared file-list cache must trigger a fresh listing, never stale content",
    );
    assertEquals(
      counts.listAllFiles,
      2,
      "the invalidated listing must be refetched exactly once",
    );
  });

  it("serves later module reads from the warmed listing when cache storage retains nothing", async () => {
    // Caching disabled is the sharpest form of "the cache write did not
    // retain": setAsync is a no-op, exactly like an oversized listing dropped
    // by the memory cache or a failed backend write. Without in-adapter
    // retention every module lookup would start and await its own full
    // listing fetch -- more API traffic than the per-file probing this
    // change replaced.
    const files: StubFile[] = Array.from({ length: 8 }, (_, index) => ({
      path: `components/mod${index}.tsx`,
      content: `export const mod${index} = ${index};`,
    }));
    const { adapter, counts } = await createDraftAdapter(files, false);

    const contents: string[] = [];
    for (const file of files) {
      contents.push(await adapter.readTextFile(file.path));
    }

    assertEquals(
      contents,
      files.map((file) => file.content),
      "every module must be served with its draft content",
    );
    assertEquals(
      counts.listAllFiles,
      1,
      "a non-retaining cache must not turn each module lookup into its own listing fetch",
    );
    assertEquals(
      counts.getFileContent,
      0,
      "module reads must come from the warmed listing, not per-file API probes",
    );
  });

  it("drops the retained listing on a poke so a non-retaining cache never serves stale drafts", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'v1';" },
    ];
    const { adapter, counts } = await createDraftAdapter(files, false);

    assertEquals(
      await adapter.readTextFile("pages/index.tsx"),
      "export default 'v1';",
      "first read must see the initial draft",
    );

    files[0] = { path: "pages/index.tsx", content: "export default 'v2';" };
    const context = adapter.getContentContext();
    if (!context) throw new Error("content context required");
    const internals = adapter as unknown as {
      clearMemoryCaches: () => void;
    };

    await pokeSourceSnapshot(
      adapter,
      buildFileListCacheKey(context),
      files.map((file) => ({ ...file })),
    );

    assertEquals(
      await adapter.readTextFile("pages/index.tsx"),
      "export default 'v2';",
      "a poked snapshot must win over the retained listing",
    );

    // A poke that could not carry files inline only clears memory caches. The
    // retained listing must go with them, or the next read serves the old draft.
    files[0] = { path: "pages/index.tsx", content: "export default 'v3';" };
    internals.clearMemoryCaches();

    assertEquals(
      await adapter.readTextFile("pages/index.tsx"),
      "export default 'v3';",
      "clearing memory caches must invalidate the retained listing",
    );
    assertEquals(
      counts.listAllFiles,
      3,
      "initial warmup, poke ingestion and later memory invalidation each list once",
    );
  });

  it("discards a warmup that resolves after a newer snapshot replaced it", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'v1';" },
    ];
    const { adapter, counts } = await createDraftAdapter(files);

    // Hold the listing fetch open so a WebSocket snapshot can land while it is
    // in flight. The fetch resolves with the listing as it was *before* the
    // snapshot -- writing that through would roll the cache back to v1.
    let signalFetchStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      signalFetchStarted = resolve;
    });
    let releaseFetch: (() => void) | undefined;
    const fetchReleased = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const client = adapter.getClient() as unknown as {
      listAllFiles: () => Promise<Array<{ path: string; content?: string }>>;
    };
    const staleListing = files.map((file) => ({ ...file }));
    client.listAllFiles = async () => {
      counts.listAllFiles++;
      signalFetchStarted?.();
      await fetchReleased;
      return staleListing;
    };

    const readPromise = adapter.readTextFile("pages/index.tsx");
    await fetchStarted;

    const context = adapter.getContentContext();
    if (!context) throw new Error("content context required");
    const cacheKey = buildFileListCacheKey(context);
    const internals = adapter as unknown as {
      cache: { getAsync: <T>(key: string) => Promise<T | undefined> };
    };
    await pokeSourceSnapshot(adapter, cacheKey, [
      { path: "pages/index.tsx", content: "export default 'v2';" },
    ]);

    releaseFetch?.();

    assertEquals(
      await readPromise,
      "export default 'v2';",
      "a warmup that started before the poke must not answer with its pre-poke listing",
    );

    const cached = await internals.cache.getAsync<Array<{ path: string; content?: string }>>(
      cacheKey,
    );
    assertEquals(
      cached?.[0]?.content,
      "export default 'v2';",
      "the obsolete warmup must not overwrite the newer snapshot in the cache",
    );
  });

  it("discards a warmup that resolves after a poke clears memory caches", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'v1';" },
    ];
    const { adapter, counts } = await createDraftAdapter(files);

    let releaseFetch: (() => void) | undefined;
    const fetchReleased = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const client = adapter.getClient() as unknown as {
      listAllFiles: () => Promise<Array<{ path: string; content?: string }>>;
    };
    const staleListing = files.map((file) => ({ ...file }));
    client.listAllFiles = async () => {
      counts.listAllFiles++;
      await fetchReleased;
      return staleListing;
    };

    const readPromise = adapter.readTextFile("pages/index.tsx");
    await waitFor(() => Promise.resolve(counts.listAllFiles === 1));

    files[0] = { path: "pages/index.tsx", content: "export default 'v2';" };
    const internals = adapter as unknown as {
      clearMemoryCaches: () => void;
    };
    internals.clearMemoryCaches();
    releaseFetch?.();

    assertEquals(
      await readPromise,
      "export default 'v2';",
      "a pre-poke warmup must not answer after the poke invalidates memory caches",
    );
    assertEquals(
      counts.getFileContent,
      1,
      "the invalidated warmup must fall back to a fresh exact-file read",
    );
  });

  it("discards a warmup when a poke lands during its cache write", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'v1';" },
    ];
    const { adapter, counts } = await createDraftAdapter(files);

    let markSetStarted: (() => void) | undefined;
    const setStarted = new Promise<void>((resolve) => {
      markSetStarted = resolve;
    });
    let releaseSet: (() => void) | undefined;
    const setReleased = new Promise<void>((resolve) => {
      releaseSet = resolve;
    });
    const internals = adapter as unknown as {
      cache: {
        setAsync: (key: string, value: unknown) => Promise<void>;
      };
      clearMemoryCaches: () => void;
    };
    const setAsync = internals.cache.setAsync.bind(internals.cache);
    internals.cache.setAsync = async (key, value) => {
      markSetStarted?.();
      await setReleased;
      await setAsync(key, value);
    };

    const readPromise = adapter.readTextFile("pages/index.tsx");
    await setStarted;

    files[0] = { path: "pages/index.tsx", content: "export default 'v2';" };
    internals.clearMemoryCaches();
    releaseSet?.();

    assertEquals(
      await readPromise,
      "export default 'v2';",
      "a cache write that finishes after the poke must not publish its old listing",
    );
    assertEquals(
      counts.getFileContent,
      1,
      "the superseded cache write must fall back to a fresh exact-file read",
    );
  });

  it("discards a replacement snapshot invalidated during its cache write", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'v2';" },
    ];
    const { adapter } = await createDraftAdapter(files);
    const context = adapter.getContentContext();
    if (!context) throw new Error("content context required");

    let markSetStarted: (() => void) | undefined;
    const setStarted = new Promise<void>((resolve) => {
      markSetStarted = resolve;
    });
    let releaseSet: (() => void) | undefined;
    const setReleased = new Promise<void>((resolve) => {
      releaseSet = resolve;
    });
    const internals = adapter as unknown as {
      cache: {
        setAsync: (key: string, value: unknown) => Promise<void>;
      };
      clearMemoryCaches: () => void;
    };
    const setAsync = internals.cache.setAsync.bind(internals.cache);
    internals.cache.setAsync = async (key, value) => {
      markSetStarted?.();
      await setReleased;
      await setAsync(key, value);
    };

    const replacement = pokeSourceSnapshot(adapter, buildFileListCacheKey(context), [{
      path: "pages/index.tsx",
      content: "export default 'v1';",
    }]);
    await setStarted;

    // A second poke clears memory immediately, then its selective refresh can
    // fail. The first poke's delayed write must not become the retained answer.
    internals.clearMemoryCaches();
    releaseSet?.();
    await replacement;

    assertEquals(
      await adapter.readTextFile("pages/index.tsx"),
      "export default 'v2';",
      "a replacement invalidated during its write must not retain the older draft",
    );
  });

  it("discards a source refresh invalidated during its cache write", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'v1';" },
    ];
    const { adapter } = await createDraftAdapter(files);
    (adapter.getClient() as unknown as { getProjectId: () => string | undefined }).getProjectId =
      () => undefined;
    let markSetStarted: (() => void) | undefined;
    const setStarted = new Promise<void>((resolve) => {
      markSetStarted = resolve;
    });
    let releaseSet: (() => void) | undefined;
    const setReleased = new Promise<void>((resolve) => {
      releaseSet = resolve;
    });
    const internals = adapter as unknown as {
      cache: {
        setAsync: (key: string, value: unknown) => Promise<void>;
      };
      clearMemoryCaches: () => void;
    };
    const setAsync = internals.cache.setAsync.bind(internals.cache);
    internals.cache.setAsync = async (key, value) => {
      markSetStarted?.();
      await setReleased;
      await setAsync(key, value);
    };

    const refresh = adapter.refreshSourceSnapshot("poll");
    await setStarted;

    files[0] = { path: "pages/index.tsx", content: "export default 'v2';" };
    internals.clearMemoryCaches();
    releaseSet?.();
    await refresh;

    assertEquals(
      await adapter.readTextFile("pages/index.tsx"),
      "export default 'v2';",
      "a refresh invalidated during its write must not retain the older draft",
    );
  });

  it("discards a replacement invalidated while waiting for the mutation queue", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default 'v2';" },
    ];
    const { adapter } = await createDraftAdapter(files);
    const context = adapter.getContentContext();
    if (!context) throw new Error("content context required");
    const cacheKey = buildFileListCacheKey(context);
    let markSetStarted: (() => void) | undefined;
    const setStarted = new Promise<void>((resolve) => {
      markSetStarted = resolve;
    });
    let releaseSet: (() => void) | undefined;
    const setReleased = new Promise<void>((resolve) => {
      releaseSet = resolve;
    });
    const internals = adapter as unknown as {
      cache: {
        setAsync: (key: string, value: unknown) => Promise<void>;
      };
      clearMemoryCaches: () => void;
    };
    const setAsync = internals.cache.setAsync.bind(internals.cache);
    let setCalls = 0;
    internals.cache.setAsync = async (key, value) => {
      setCalls++;
      if (setCalls === 1) {
        markSetStarted?.();
        await setReleased;
      }
      await setAsync(key, value);
    };

    const blockingReplacement = pokeSourceSnapshot(adapter, cacheKey, [
      { path: "pages/index.tsx", content: "export default 'v0';" },
    ]);
    await setStarted;
    const listingsBeforeQueue = draftCounts.get(adapter)!.listAllFiles;
    const queuedReplacement = pokeSourceSnapshot(adapter, cacheKey, [
      { path: "pages/index.tsx", content: "export default 'v1';" },
    ]);

    await waitFor(() =>
      Promise.resolve(
        draftCounts.get(adapter)!.listAllFiles > listingsBeforeQueue,
      ), 3000);
    internals.clearMemoryCaches();
    releaseSet?.();
    await Promise.all([blockingReplacement, queuedReplacement]);

    assertEquals(
      await adapter.readTextFile("pages/index.tsx"),
      "export default 'v2';",
      "a queued replacement must keep the generation from when it was requested",
    );
  });

  it("answers a preview root render's module probes from the single listing fetch", async () => {
    // A default project's module graph, exactly as the listing returns it.
    const modulePaths = [
      "app/layout",
      "pages/index",
      "components/Welcome",
      "components/app",
      "components/Header",
      "components/Footer",
      "styles/globals",
    ];
    const files: StubFile[] = modulePaths.map((modulePath) => ({
      path: `${modulePath}.tsx`,
      content: `export const source = "${modulePath}";`,
    }));
    const { adapter, counts } = await createDraftAdapter(files, true, true);

    // `mdx.load_module_esm` -> `mdx.fetch_module` asks for every import
    // specifier once per candidate extension. None of these spellings exist,
    // and the listing this render already fetched says so.
    const probedExtensions = [".js", ".jsx", ".ts", ".md", ".mdx"];
    for (const modulePath of modulePaths) {
      for (const extension of probedExtensions) {
        assertEquals(
          await adapter.exists(`${modulePath}${extension}`),
          false,
          `${modulePath}${extension} is not in the listing`,
        );
      }
    }

    // Freshness is unchanged: the listing still answers the real modules.
    for (const file of files) {
      assertEquals(await adapter.readTextFile(file.path), file.content);
    }

    assertEquals(
      counts.listingRequests,
      1,
      "a preview root render must cost exactly one file-listing request",
    );
  });

  it("stops trusting the listing for absent paths once a poke lands", async () => {
    const files: StubFile[] = [
      { path: "pages/index.tsx", content: "export default function Home() {}" },
    ];
    const { adapter, counts } = await createDraftAdapter(files, true, true);

    assertEquals(
      await adapter.exists("components/Welcome.tsx"),
      false,
      "the file does not exist yet, and the listing is authoritative about that",
    );
    assertEquals(counts.listingRequests, 1, "the absent path must not cost a probe");

    // The user creates the file; the WebSocket poke replaces the snapshot.
    files.push({ path: "components/Welcome.tsx", content: "export const Welcome = 1;" });
    const context = adapter.getContentContext();
    if (!context) throw new Error("content context required");
    await pokeSourceSnapshot(
      adapter,
      buildFileListCacheKey(context),
      files.map((file) => ({ ...file })),
    );

    assertEquals(
      await adapter.exists("components/Welcome.tsx"),
      true,
      "a poked snapshot must retire the previous listing's authority, not serve its absence",
    );
    assertEquals(
      await adapter.readTextFile("components/Welcome.tsx"),
      "export const Welcome = 1;",
      "the new file must be readable immediately after the poke",
    );
  });

  it("still falls back to the API when no listing is available at all", async () => {
    const { adapter } = await createDraftAdapter([], true, true);

    // No listing can be fetched, so nothing is authoritative: a miss must fall
    // through to the API rather than being reported absent on no evidence.
    const client = adapter.getClient() as unknown as {
      listAllFiles: () => Promise<Array<{ path: string }>>;
      searchFiles: (pattern: string) => Promise<Array<{ path: string }>>;
    };
    client.listAllFiles = () => Promise.reject(new Error("listing unavailable"));
    let searched = 0;
    client.searchFiles = (pattern: string) => {
      searched++;
      return Promise.resolve(
        pattern === "components/Late.*" ? [{ path: "components/Late.tsx" }] : [],
      );
    };

    assertEquals(
      await adapter.resolveFile("components/Late"),
      "components/Late.tsx",
      "without any listing the API search must still run",
    );
    assertEquals(searched > 0, true, "the API fallback must not be disabled unconditionally");
  });
  it("still recovers a branch miss when the index is not authoritative", async () => {
    // The fan-out gate disables snapshot recovery while the index can answer.
    // Raised in review: nothing pinned that recovery still works when it
    // cannot — i.e. that the gate narrows the path rather than closing it.
    // The oracle is the recovered file itself: a request counter cannot tell a
    // snapshot refresh apart from the ordinary listing probe.
    const files: StubFile[] = [{ path: "app/page.tsx", content: "export default () => null;" }];
    const { adapter } = await createDraftAdapter(files, true, true);

    assertEquals(
      (await adapter.readdir("app")).map((entry) => entry.path),
      ["app/page.tsx"],
      "the pre-edit listing answers from the index",
    );

    files.push({ path: "lib/util.ts", content: "export const util = 1;" });

    const branchSourcePrefix = buildFileCacheKeyPrefix(adapter.getContentContext());
    let entries: Array<{ path: string }>;
    try {
      addPendingInvalidation(branchSourcePrefix);
      entries = await adapter.readdir("lib");
    } finally {
      removePendingInvalidation(branchSourcePrefix);
    }

    assertEquals(
      entries.map((entry) => entry.path),
      ["lib/util.ts"],
      "a recoverable snapshot must refresh and list the new file when the index cannot answer",
    );
  });

  it("lets index authority expire so a missed poke cannot wedge recovery shut", async () => {
    // INDEX_AUTHORITY_LIMIT_MS is the only thing bounding a MISSED poke: a poke
    // that never arrives would otherwise leave the gate closed forever against
    // a listing that predates the edit.
    const files: StubFile[] = [{ path: "app/page.tsx", content: "export default () => null;" }];
    const { adapter } = await createDraftAdapter(files, true, true);
    await adapter.resolveFile("app/page");

    const statOps = (adapter as unknown as {
      statOps: { isIndexAuthoritative(): boolean; indexBuiltAt: number };
    }).statOps;
    assertEquals(statOps.isIndexAuthoritative(), true, "fresh index answers authoritatively");

    // Age the index past the window rather than sleeping through it.
    statOps.indexBuiltAt = Date.now() - (5 * 60 * 1000 + 1);
    assertEquals(
      statOps.isIndexAuthoritative(),
      false,
      "authority must lapse so recovery turns back on without a poke",
    );
  });

  it("renews index authority when an expired refresh finds the snapshot unchanged", async () => {
    // The expiry above is a safety valve, not a budget: crossing it must cost
    // ONE re-check, not one per probe. A preview open longer than the window
    // whose refresh keeps confirming "nothing changed" must not slide back
    // into the per-probe fan-out this whole change exists to remove.
    const files: StubFile[] = [{ path: "app/page.tsx", content: "export default () => null;" }];
    const { adapter, counts } = await createDraftAdapter(files, true, true);

    // A preview that has been open a while: the listing is warm and a snapshot
    // has been recorded, so later refreshes have a baseline to compare against
    // and can come back unchanged.
    assertEquals(await adapter.exists("app/page.tsx"), true);
    await adapter.refreshSourceSnapshot("test-warmup");
    assertEquals(await adapter.exists("app/page.tsx"), true);

    const statOps = (adapter as unknown as {
      statOps: { isIndexAuthoritative(): boolean; indexBuiltAt: number };
    }).statOps;
    assertEquals(statOps.isIndexAuthoritative(), true, "the warm index answers authoritatively");

    // Five idle minutes pass. Age the index rather than sleeping through it.
    statOps.indexBuiltAt = Date.now() - (5 * 60 * 1000 + 1);

    // The first probe past the window re-checks the API, as designed.
    const beforeFirstMiss = counts.listingRequests;
    assertEquals(await adapter.exists("components/Missing-one.tsx"), false);
    assertEquals(
      counts.listingRequests > beforeFirstMiss,
      true,
      "the first probe past the window must re-check the listing against the API",
    );

    // That re-check confirmed the listing, so the index built from it describes
    // the current snapshot again. Every later probe must be answered from it.
    const afterFirstMiss = counts.listingRequests;
    assertEquals(await adapter.exists("components/Missing-two.tsx"), false);
    assertEquals(
      counts.listingRequests,
      afterFirstMiss,
      "an unchanged refresh must renew index authority, not leave each later probe to re-check",
    );
  });

  it("still sees an edit whose poke was missed once the renewed window lapses", async () => {
    // The other half of the renewal: it must not turn "unchanged once" into
    // "never re-check again". Each renewal buys exactly one more window, and
    // an edit that arrives without a poke must be picked up when that lapses.
    const files: StubFile[] = [{ path: "app/page.tsx", content: "export default () => null;" }];
    const { adapter } = await createDraftAdapter(files, true, true);

    assertEquals(await adapter.exists("app/page.tsx"), true);
    await adapter.refreshSourceSnapshot("test-warmup");
    assertEquals(await adapter.exists("app/page.tsx"), true);

    const statOps = (adapter as unknown as {
      statOps: { isIndexAuthoritative(): boolean; indexBuiltAt: number };
    }).statOps;
    const expire = () => {
      statOps.indexBuiltAt = Date.now() - (5 * 60 * 1000 + 1);
    };

    // Window one lapses against an unchanged listing, so authority is renewed.
    // Probe a path unrelated to the edit below: a path that misses while the
    // window is open is memoised as a recent recovery failure, which would
    // suppress the recovery this test is here to observe.
    expire();
    assertEquals(await adapter.exists("components/Unrelated.tsx"), false);
    assertEquals(
      statOps.isIndexAuthoritative(),
      true,
      "the confirming refresh renews the window",
    );

    // The user now creates the file and the poke never reaches us.
    files.push({ path: "components/Welcome.tsx", content: "export const Welcome = 1;" });
    assertEquals(
      await adapter.exists("components/Welcome.tsx"),
      false,
      "inside the renewed window the index still answers from the confirmed listing",
    );

    // Window two lapses. The renewal bought a window, not immunity.
    expire();
    assertEquals(
      await adapter.exists("components/Welcome.tsx"),
      true,
      "a missed poke must still surface once the renewed window expires",
    );
    assertEquals(
      await adapter.readTextFile("components/Welcome.tsx"),
      "export const Welcome = 1;",
      "the recovered snapshot must serve the missed file's content",
    );
  });

  for (const cacheEnabled of [true, false]) {
    it(
      `lists sources once for a fresh credential across config load and discovery (cache ${
        cacheEnabled ? "enabled" : "disabled"
      })`,
      async () => {
        const files: StubFile[] = [
          { path: "veryfront.config.ts", content: "export default {};" },
          { path: "agents/assistant.ts", content: "export default {};" },
          { path: "tools/search.ts", content: "export default {};" },
        ];
        const fingerprints: Array<string | undefined> = [];

        // Hosted requests select one adapter per credential, so every new
        // credential initializes a fresh adapter inside its own request.
        for (const token of ["credential-a", "credential-b"]) {
          const adapter = createAdapter({
            veryfront: {
              apiBaseUrl: "https://api.example.com",
              apiToken: "test-token",
              projectSlug: "test-project",
              cache: { enabled: cacheEnabled },
            },
          });
          const counts = stubClient(adapter, files);
          const internals = adapter as unknown as {
            client: {
              initialize: () => Promise<void>;
              getProjectSlug: () => string;
              getProjectId: () => string;
              getCachedProject: () => { provider: string; layout: string };
            };
          };
          internals.client.initialize = () => Promise.resolve();
          internals.client.getProjectSlug = () => "test-project";
          internals.client.getProjectId = () => "project-123";
          internals.client.getCachedProject = () => ({ provider: "veryfront", layout: "default" });

          adapter.setContentContext({
            sourceType: "branch",
            projectSlug: "test-project",
            branch: "main",
          });

          await runWithRequestContext(
            { projectSlug: "test-project", projectId: "project-123", token, branch: "main" },
            async () => {
              await adapter.initialize();
              await adapter.ensureSourceSnapshotFresh("config-load", undefined, true);
              await adapter.readTextFile("veryfront.config.ts");
              await adapter.ensureSourceSnapshotFresh("primitive-discovery");
              await adapter.stat("agents");
              await adapter.readdir("agents");
              await adapter.readTextFile("agents/assistant.ts");
              fingerprints.push(await adapter.getSourceSnapshotFingerprint());
            },
          );

          assertEquals(
            counts.listingRequests,
            1,
            `${token} must reuse the listing its adapter fetched during initialization`,
          );
          assertEquals(counts.getFileContent, 0, "the listing must answer every read");
          adapter.dispose();
        }

        assertEquals(typeof fingerprints[0], "string");
        assertEquals(
          fingerprints[1],
          fingerprints[0],
          "identical sources must report one content fingerprint across credentials",
        );
      },
    );
  }

  it("applies a branch poke delivered inside a credential-scoped request context", async () => {
    const { adapter, counts } = await createDraftAdapter([
      { path: "pages/index.tsx", content: "export default 'before';" },
    ]);
    const context = adapter.getContentContext()!;

    // Hosted adapters connect their WebSocket inside the initializing request,
    // so poke handlers run with that request's credential context.
    await runWithRequestContext(
      { projectSlug: "test-project", token: "credential-a", branch: "main" },
      async () => {
        const applied = await pokeSourceSnapshot(adapter, buildFileListCacheKey(context), [
          { path: "pages/index.tsx", content: "export default 'after';" },
        ]);
        assertEquals(typeof applied, "number", "the poked snapshot must be applied");
        assertEquals(await adapter.readTextFile("pages/index.tsx"), "export default 'after';");
      },
    );
    assertEquals(
      counts.listingRequests,
      1,
      "only poke ingestion lists; the read reuses that listing",
    );
  });

  it("keeps branch absence authority when the listing comes from the cache", async () => {
    const files: StubFile[] = [{ path: "pages/index.tsx", content: "export default 1;" }];
    const { adapter, counts } = await createDraftAdapter(files);
    const internals = adapter as unknown as {
      cache: { set: (key: string, value: unknown) => void };
      getCurrentFileListCacheKey: () => string | undefined;
      statOps: { isIndexAuthoritative(): boolean };
    };
    // Written by another credential or another pod: cached, never retained here.
    internals.cache.set(
      internals.getCurrentFileListCacheKey()!,
      files.map((file) => ({ ...file })),
    );

    assertEquals(await adapter.exists("components/Missing.tsx"), false);
    assertEquals(await adapter.exists("components/Other.tsx"), false);
    assertEquals(internals.statOps.isIndexAuthoritative(), true);
    assertEquals(counts.listingRequests, 0, "absent branch probes must not search or relist");
  });

  it("dates only its own retained listing, from when the fetch started", async () => {
    const files: StubFile[] = [{ path: "pages/index.tsx", content: "export default 1;" }];
    const { adapter } = await createDraftAdapter(files);
    const client = adapter.getClient() as unknown as {
      listAllFiles: () => Promise<Array<{ path: string; content?: string }>>;
    };
    const listAllFiles = client.listAllFiles;
    let fetchCalledAt = 0;
    let fetchStarted = 0;
    client.listAllFiles = async () => {
      fetchCalledAt = Date.now();
      fetchStarted = performance.now();
      await new Promise((resolve) => setTimeout(resolve, 25));
      return await listAllFiles();
    };
    const internals = adapter as unknown as {
      clearRetainedFileList: () => void;
      statOps: {
        contextProvider: {
          getFileList: () => Promise<Array<{ path: string }> | undefined>;
          getFileListVerifiedAt: (files: readonly unknown[]) => number | undefined;
          getFileListAgeMs: (files: readonly unknown[]) => number | undefined;
        };
      };
    };
    const provider = internals.statOps.contextProvider;

    const warmed = await provider.getFileList();
    assertEquals(Array.isArray(warmed), true, "the warmup must return a listing");
    const verifiedAt = provider.getFileListVerifiedAt(warmed!);
    const elapsed = performance.now() - fetchStarted;
    assertEquals(provider.getFileListAgeMs(warmed!)! >= elapsed, true);
    assertEquals(provider.getFileListAgeMs([...warmed!]), undefined);
    assertEquals(typeof verifiedAt, "number", "the retained warmup listing is dated");
    assertEquals(
      verifiedAt! <= fetchCalledAt,
      true,
      "the listing is confirmed as of the fetch start, not when it was applied",
    );
    assertEquals(
      provider.getFileListVerifiedAt(warmed!.map((file) => ({ ...file }))),
      undefined,
      "an equal listing the adapter did not retain is not vouched for",
    );

    internals.clearRetainedFileList();
    const cached = await provider.getFileList();
    assertEquals(provider.getFileListAgeMs(warmed!), undefined);
    assertEquals(provider.getFileListAgeMs(cached!), undefined);
    assertEquals(Array.isArray(cached), true, "the listing is still cached");
    assertEquals(
      provider.getFileListVerifiedAt(cached!),
      undefined,
      "a listing read back from the cache has no verified time",
    );
  });

  it("deletes the stat prefix inside a resolution drop on changed refreshes and warmups", async () => {
    const files: StubFile[] = [{ path: "pages/index.tsx", content: "export default 1;" }];
    const { adapter } = await createDraftAdapter(files);
    const statPrefix = buildStatCacheKeyPrefix(adapter.getContentContext());
    const internals = adapter as unknown as {
      cache: { deleteByPrefixAsync: (prefix: string) => Promise<number>; clear: () => void };
      clearRetainedFileList: () => void;
      statOps: { resolveDropsInFlight: number };
    };
    const dropsInFlight: number[] = [];
    const deleteByPrefixAsync = internals.cache.deleteByPrefixAsync.bind(internals.cache);
    internals.cache.deleteByPrefixAsync = (prefix) => {
      if (prefix.startsWith(statPrefix)) dropsInFlight.push(internals.statOps.resolveDropsInFlight);
      return deleteByPrefixAsync(prefix);
    };

    // A warmup records the first snapshot; a refresh that finds an edit drops.
    assertEquals(await adapter.readTextFile("pages/index.tsx"), "export default 1;");
    files[0] = { path: "pages/index.tsx", content: "export default 2;" };
    await adapter.refreshSourceSnapshot("changed-refresh");
    assertEquals(dropsInFlight.length > 0, true, "a changed refresh deletes the stat prefix");
    assertEquals(dropsInFlight.every((count) => count > 0), true, "inside dropCachedResolutions");

    // A warmup that finds an edit after the listing expired drops as well.
    dropsInFlight.length = 0;
    internals.clearRetainedFileList();
    internals.cache.clear();
    files[0] = { path: "pages/index.tsx", content: "export default 3;" };
    assertEquals(await adapter.readTextFile("pages/index.tsx"), "export default 3;");
    assertEquals(dropsInFlight.length > 0, true, "a changed warmup deletes the stat prefix");
    assertEquals(dropsInFlight.every((count) => count > 0), true, "inside dropCachedResolutions");
  });
});
