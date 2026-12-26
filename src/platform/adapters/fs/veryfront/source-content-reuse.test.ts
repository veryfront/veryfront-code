import "#veryfront/schemas/_test-setup.ts";
import { API_CLIENT_ERROR } from "#veryfront/errors";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { createTestServiceToken } from "#veryfront/proxy/_test-service-token.ts";
import {
  enablePrivateVeryfrontApiClientSourceContext,
  VeryfrontApiClient,
} from "../../veryfront-api-client/client.ts";
import type { VeryfrontFSAdapter } from "./adapter.ts";
import { fetchSourceListingForContext } from "./adapter-content-context.ts";
import { createAdapter, getAdapterTestTransport, waitFor } from "./adapter.test-helpers.ts";
import { runWithRequestContext } from "./request-context.ts";
import {
  admitVerifiedSourceContents,
  assembleSourceListing,
  hasVerifiedSourceContents,
  resetSourceContentStore,
} from "./source-content-store.ts";

interface SourceFile {
  path: string;
  content: string;
  checksum: string;
}

interface ListingCounts {
  fullListings: number;
  metadataListings: number;
  fileReads: number;
  listingCacheWrites: number;
  listingCacheReads: number;
}

async function sha256Hex(content: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

async function sourceFiles(entries: Record<string, string>): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for (const [path, content] of Object.entries(entries)) {
    files.push({ path, content, checksum: await sha256Hex(content) });
  }
  return files;
}

/**
 * One hosted credential: a fresh adapter whose API client answers with the
 * files that credential may see. A listing that selects fields returns
 * metadata only, as the API does for `fields=(...)` without `content`.
 */
function createCredentialAdapter(
  visibleFiles: () => SourceFile[],
  options: { failMetadataStatus?: number; distributedCache?: boolean; projectToken?: string } = {},
): {
  adapter: VeryfrontFSAdapter;
  counts: ListingCounts;
} {
  const adapter = createAdapter({
    veryfront: {
      apiBaseUrl: "https://api.example.com",
      apiToken: options.projectToken ?? "test-token",
      projectId: "project-123",
      proxyMode: !!options.projectToken,
      projectSlug: "test-project",
      cache: { enabled: true },
    },
  });
  const counts: ListingCounts = {
    fullListings: 0,
    metadataListings: 0,
    fileReads: 0,
    listingCacheWrites: 0,
    listingCacheReads: 0,
  };
  const internals = adapter as unknown as {
    client: {
      initialize: () => Promise<void>;
      getProjectSlug: () => string;
      getProjectId: () => string;
      getCachedProject: () => { provider: string; layout: string };
      listAllFiles: (options?: { withoutContent?: boolean }) => Promise<unknown[]>;
      getFileContent: (path: string) => Promise<string>;
      getFileContentBytesWithinLimit: (path: string) => Promise<Uint8Array>;
    };

    cache: {
      isDistributed: () => boolean;
      setAsync: (key: string, value: unknown) => Promise<void>;
      getAsync: (key: string) => Promise<unknown>;
    };
  };
  const failMetadataStatus = options.failMetadataStatus;
  const omitChecksum = !!options.projectToken;
  internals.client.initialize = () => Promise.resolve();
  internals.client.getProjectSlug = () => "test-project";
  internals.client.getProjectId = () => "project-123";
  internals.client.getCachedProject = () => ({ provider: "veryfront", layout: "default" });
  internals.client.listAllFiles = (options) => {
    if (options?.withoutContent) {
      counts.metadataListings++;
      if (failMetadataStatus !== undefined) {
        return Promise.reject(
          API_CLIENT_ERROR.create({
            detail: "Metadata listing failed",
            status: failMetadataStatus,
          }),
        );
      }
      return Promise.resolve(
        visibleFiles().map((file) => ({
          id: `id:${file.path}`,
          path: file.path,
          checksum: omitChecksum ? undefined : file.checksum,
          // Without content, the API reports the stored byte length.
          size: new TextEncoder().encode(file.content).length,
          type: "file",
          updated_at: "2026-10-02T12:00:00.000Z",
        })),
      );
    }
    counts.fullListings++;
    return Promise.resolve(
      visibleFiles().map((file) => ({
        id: `id:${file.path}`,
        path: file.path,
        content: file.content,
        checksum: omitChecksum ? undefined : file.checksum,
        size: new TextEncoder().encode(file.content).length,
        type: "file",
        updated_at: "2026-10-02T12:00:00.000Z",
      })),
    );
  };
  const readVisible = (path: string) => {
    counts.fileReads++;
    const file = visibleFiles().find((candidate) => candidate.path === path);
    if (!file) return Promise.reject(new Error(`404 Not Found: ${path}`));
    return Promise.resolve(file.content);
  };
  internals.client.getFileContent = readVisible;
  internals.client.getFileContentBytesWithinLimit = async (path) =>
    new TextEncoder().encode(await readVisible(path));

  if (options.distributedCache) internals.cache.isDistributed = () => true;
  const setAsync = internals.cache.setAsync.bind(internals.cache);
  internals.cache.setAsync = (key, value) => {
    if (key.startsWith("files:")) counts.listingCacheWrites++;
    return setAsync(key, value);
  };
  const getAsync = internals.cache.getAsync.bind(internals.cache);
  internals.cache.getAsync = (key) => {
    if (key.startsWith("files:")) counts.listingCacheReads++;
    return getAsync(key);
  };

  adapter.setContentContext({ sourceType: "branch", projectSlug: "test-project", branch: "main" });
  return { adapter, counts };
}

function asCredential<T>(token: string, operation: () => Promise<T>): Promise<T> {
  return runWithRequestContext(
    { projectSlug: "test-project", projectId: "project-123", token, branch: "main" },
    operation,
  );
}

describe("source content reuse across fresh credentials", () => {
  beforeEach(() => resetSourceContentStore());
  afterEach(() => resetSourceContentStore());

  it("keeps visitor reuse across project listings that cannot report checksums", async () => {
    const projectId = "project-123";
    const context = { sourceType: "branch", projectSlug: "demo", branch: "main" } as const;
    const projectToken = createTestServiceToken({ projectId });
    const [source] = await sourceFiles({ "page.ts": "export {}" });
    const reads: string[] = [];
    async function read(apiToken: string) {
      const client = new VeryfrontApiClient({
        apiBaseUrl: "https://api.example.com",
        apiToken,
        projectId,
        projectSlug: context.projectSlug,
        proxyMode: true,
      });
      enablePrivateVeryfrontApiClientSourceContext(client);
      const operations = (client as unknown as { operations: object }).operations;
      Object.defineProperty(operations, "request", {
        value: (endpoint: string) => {
          const url = new URL(endpoint, "https://api.example.com");
          const project = url.pathname.includes("/branches/");
          const metadata = url.searchParams.has("fields");
          reads.push([project ? "project" : "visitor", metadata ? "metadata" : "full"].join(" "));
          const file = {
            path: source!.path,
            type: "file",
            size: source!.content.length,
            updated_at: "2026-10-02T00:00:00.000Z",
            ...(!metadata && { content: source!.content }),
            ...(!project && { checksum: source!.checksum }),
          };
          return Promise.resolve({
            data: [file],
            page_info: { self: null, first: null, next: null, prev: null },
          });
        },
      });
      const result = await fetchSourceListingForContext(client, context, "demo/main");
      assertEquals(result.files[0]?.content, source!.content);
      return result.contentReused;
    }

    assertEquals(await read("visitor-one"), false);
    assertEquals(await read(projectToken), false);
    assertEquals(await read("visitor-two"), true);
    assertEquals(reads, ["visitor full", "project full", "visitor metadata"]);
  });

  it("fills a fresh credential's listing from verified contents without a second full listing", async () => {
    const files = await sourceFiles({
      "veryfront.config.ts": "export default {};",
      "agents/assistant.ts": "export default { id: 'assistant' };",
      "tools/search.ts": "export default {};",
    });

    const first = createCredentialAdapter(() => files);
    const firstFingerprint = await asCredential("credential-a", async () => {
      await first.adapter.initialize();
      return await first.adapter.getSourceSnapshotFingerprint();
    });
    assertEquals(first.counts.fullListings, 1, "a cold process lists sources with content once");
    first.adapter.dispose();

    const second = createCredentialAdapter(() => files, { distributedCache: true });
    await asCredential("credential-b", async () => {
      await second.adapter.initialize();
      await second.adapter.ensureSourceSnapshotFresh("config-load", undefined, true);
      assertEquals(
        await second.adapter.readTextFile("agents/assistant.ts"),
        "export default { id: 'assistant' };",
      );
      assertEquals(await second.adapter.exists("tools/search.ts"), true);
      assertEquals(
        await second.adapter.getSourceSnapshotFingerprint(),
        firstFingerprint,
        "reused contents must describe the same source snapshot",
      );
    });

    assertEquals(second.counts.fullListings, 0, "a fresh credential must not relist contents");
    assertEquals(
      second.counts.metadataListings,
      1,
      "a fresh credential lists its own file metadata once",
    );
    assertEquals(second.counts.fileReads, 0, "the assembled listing must answer every read");
    assertEquals(
      second.counts.listingCacheWrites,
      0,
      "an assembled listing must not be uploaded to the distributed listing cache",
    );
    assertEquals(
      second.counts.listingCacheReads,
      0,
      "reads must use the retained listing instead of the listing cache",
    );
    second.adapter.dispose();
  });

  it("keeps an unchanged Unicode branch fingerprint across a strict metadata refresh", async () => {
    const files = await sourceFiles({
      "agents/assistant.ts": "export default {};",
      "mailboxes/inbox/fixture/ingested.json": '{"filename":"rechnung résumé.txt"}',
    });
    const first = createCredentialAdapter(() => files);
    try {
      await asCredential("credential-unicode", async () => {
        await first.adapter.initialize();
        const before = await first.adapter.getSourceSnapshotFingerprint({
          purpose: "agent-config",
        });
        const generation = first.adapter.getSourceSnapshotVersion();
        await first.adapter.ensureSourceSnapshotFresh("agent-source-config", { maxAgeMs: 0 });
        const after = await first.adapter.getSourceSnapshotFingerprint({ purpose: "agent-config" });
        assertEquals(after, before, "unchanged bytes must not invalidate agent configuration");
        assertEquals(first.adapter.getSourceSnapshotVersion(), generation);
      });
      assertEquals(first.counts.fullListings, 1);
      assertEquals(first.counts.metadataListings, 1);
    } finally {
      first.adapter.dispose();
    }
  });

  it("keeps entity ids answerable when a memory cache holds the assembled listing", async () => {
    const files = await sourceFiles({ "pages/index.tsx": "export default null;" });

    const first = createCredentialAdapter(() => files);
    await asCredential("credential-a", () => first.adapter.initialize());
    first.adapter.dispose();

    const second = createCredentialAdapter(() => files);
    await asCredential("credential-b", async () => {
      await second.adapter.initialize();
      assertEquals(second.adapter.getEntityIdForPath("pages/index.tsx"), "id:pages/index.tsx");
      assertEquals(second.adapter.getFilePathByEntityId("id:pages/index.tsx"), "pages/index.tsx");
    });
    assertEquals(second.counts.fullListings, 0);
    assertEquals(second.counts.listingCacheWrites, 1, "a memory cache keeps the listing locally");
    second.adapter.dispose();
  });

  it("keeps each credential's own file set when contents are reused", async () => {
    const files = await sourceFiles({
      "agents/assistant.ts": "export default {};",
      "api/secret.ts": "export const secret = 'editor-only';",
    });

    const editor = createCredentialAdapter(() => files);
    await asCredential("editor-credential", () => editor.adapter.initialize());
    editor.adapter.dispose();

    // The API hides server-function sources from a non-editor credential.
    const viewerFiles = files.filter((file) => !file.path.startsWith("api/"));
    const viewer = createCredentialAdapter(() => viewerFiles);
    await asCredential("viewer-credential", async () => {
      await viewer.adapter.initialize();
      assertEquals(await viewer.adapter.exists("agents/assistant.ts"), true);
      assertEquals(
        await viewer.adapter.exists("api/secret.ts"),
        false,
        "content reuse must never widen what a credential can see",
      );
    });
    assertEquals(viewer.counts.fullListings, 0);
    viewer.adapter.dispose();
  });

  it("lists contents again when a file changed since they were verified", async () => {
    let files = await sourceFiles({ "agents/assistant.ts": "export default 'before';" });

    const first = createCredentialAdapter(() => files);
    await asCredential("credential-a", () => first.adapter.initialize());
    first.adapter.dispose();

    files = await sourceFiles({ "agents/assistant.ts": "export default 'after';" });
    const second = createCredentialAdapter(() => files);
    await asCredential("credential-b", async () => {
      await second.adapter.initialize();
      assertEquals(
        await second.adapter.readTextFile("agents/assistant.ts"),
        "export default 'after';",
      );
    });
    assertEquals(second.counts.metadataListings, 1);
    assertEquals(second.counts.fullListings, 1, "an unknown checksum falls back to full contents");
    second.adapter.dispose();
  });

  it("lists published sources with contents and never reuses them", async () => {
    const files = await sourceFiles({ "agents/assistant.ts": "export default {};" });
    const calls: string[] = [];
    const client = {
      listAllFiles: () => {
        calls.push("branch");
        return Promise.resolve([]);
      },
      listAllEnvironmentFiles: () => {
        calls.push("environment");
        return Promise.resolve([]);
      },
      listPublishedFiles: (_projectId?: string, releaseId?: string) => {
        calls.push(`release:${releaseId}`);
        return Promise.resolve(
          files.map((file) => ({ ...file, size: 0, type: "file" as const, updated_at: "" })),
        );
      },
    } as unknown as Parameters<typeof fetchSourceListingForContext>[0];

    const listing = await fetchSourceListingForContext(
      client,
      { sourceType: "release", projectSlug: "test-project", releaseId: "release-1" },
      "source-a",
    );

    assertEquals(listing.contentReused, false);
    assertEquals(listing.files.length, 1);
    assertEquals(calls, ["release:release-1"]);
    assertEquals(hasVerifiedSourceContents("source-a"), false);
  });

  it("keeps a refresh unchanged when reused contents are not ASCII", async () => {
    const files = await sourceFiles({ "agents/greeter.ts": "export default 'Grüße 👋';" });

    const credential = createCredentialAdapter(() => files);
    await asCredential("credential-a", async () => {
      await credential.adapter.initialize();
      const version = credential.adapter.getSourceSnapshotVersion();
      await credential.adapter.refreshSourceSnapshot("test-refresh");
      assertEquals(
        credential.adapter.getSourceSnapshotVersion(),
        version,
        "an assembled listing must compare equal to the complete listing it matches",
      );
    });
    assertEquals(credential.counts.fullListings, 1);
    assertEquals(credential.counts.metadataListings, 1);
    credential.adapter.dispose();
  });

  it("lists contents when the metadata listing fails and stops retrying it", async () => {
    const files = await sourceFiles({ "agents/assistant.ts": "export default {};" });

    const first = createCredentialAdapter(() => files);
    await asCredential("credential-a", () => first.adapter.initialize());
    first.adapter.dispose();

    const second = createCredentialAdapter(() => files, { failMetadataStatus: 400 });
    await asCredential("credential-b", async () => {
      await second.adapter.initialize();
      assertEquals(await second.adapter.readTextFile("agents/assistant.ts"), "export default {};");
    });
    assertEquals(second.counts.metadataListings, 1);
    assertEquals(second.counts.fullListings, 1, "a failed metadata listing falls back to contents");
    second.adapter.dispose();
  });

  it("surfaces a server failure of the metadata listing without listing twice", async () => {
    const files = await sourceFiles({ "agents/assistant.ts": "export default {};" });

    const first = createCredentialAdapter(() => files);
    await asCredential("credential-a", () => first.adapter.initialize());
    first.adapter.dispose();

    const second = createCredentialAdapter(() => files, { failMetadataStatus: 503 });
    await asCredential("credential-b", async () => {
      await assertRejects(() => second.adapter.initialize());
    });
    assertEquals(second.counts.fullListings, 0, "a server failure must not be paid for twice");
    assertEquals(
      hasVerifiedSourceContents("https://api.example.com|branch:test-project:main"),
      true,
      "a transient failure must not disable reuse for other credentials",
    );
    second.adapter.dispose();
  });

  it("preserves verified visitor content when a project refresh has no checksum", async () => {
    const files = await sourceFiles({ "pages/index.tsx": "export default 1;" });
    const key = "https://api.example.com|branch:test-project:main";
    const projectToken = createTestServiceToken({ projectId: "project-123" });
    const credential = createCredentialAdapter(() => files, { projectToken });
    try {
      await asCredential(projectToken, async () => {
        await credential.adapter.initialize();
        await admitVerifiedSourceContents(key, files);
        assertEquals(hasVerifiedSourceContents(key), true);
        const transport = getAdapterTestTransport(credential.adapter);
        const socket = transport.sockets.at(-1)!;
        const acknowledgements = socket.sentMessages.length;
        transport.poke({ branchName: "main", changedPaths: ["pages/index.tsx"] });
        await waitFor(() => Promise.resolve(socket.sentMessages.length > acknowledgements), 2000);
        assertEquals(credential.counts.fullListings, 2);
        assertEquals(hasVerifiedSourceContents(key), true);
      });
    } finally {
      credential.adapter.dispose();
    }
  });

  it("admits poked listings so the next fresh credential reuses them", async () => {
    const files = await sourceFiles({ "pages/index.tsx": "export default 'poked';" });
    let visibleFiles = await sourceFiles({ "pages/index.tsx": "export default 'before';" });
    const credential = createCredentialAdapter(() => visibleFiles);
    await asCredential("credential-a", async () => {
      await credential.adapter.initialize();
      visibleFiles = files;
      const transport = getAdapterTestTransport(credential.adapter);
      const socket = transport.sockets.at(-1)!;
      const acknowledgements = socket.sentMessages.length;
      transport.poke({ branchName: "main", changedPaths: ["pages/index.tsx"] });
      await waitFor(() => Promise.resolve(socket.sentMessages.length > acknowledgements), 2000);
    });
    await waitFor(() =>
      Promise.resolve(
        assembleSourceListing("https://api.example.com|branch:test-project:main", files)?.[0]
          ?.content ===
          "export default 'poked';",
      )
    );
    credential.adapter.dispose();
  });

  it("evicts least recently used contents within its bound", async () => {
    resetSourceContentStore({ maxContentUnits: 10 });
    const [first, second, third] = await sourceFiles({
      "a.ts": "aaaaa",
      "b.ts": "bbbbb",
      "c.ts": "cc",
    });

    await admitVerifiedSourceContents("source-a", [first!, second!]);
    assertEquals(hasVerifiedSourceContents("source-a"), true);
    // Using the first content makes the second the least recently used.
    assertEquals(assembleSourceListing("source-a", [first!])?.length, 1);
    await admitVerifiedSourceContents("source-c", [third!]);

    assertEquals(assembleSourceListing("source-x", [first!, third!])?.length, 2);
    assertEquals(assembleSourceListing("source-x", [second!]), undefined);
  });

  it("does not remember a source whose contents exceed the bound", async () => {
    resetSourceContentStore({ maxContentUnits: 6 });
    const files = await sourceFiles({ "a.ts": "aaaaa", "b.ts": "bbbbb", "huge.ts": "x".repeat(7) });

    await admitVerifiedSourceContents("source-a", files.slice(0, 2));
    assertEquals(hasVerifiedSourceContents("source-a"), false, "an evicted file cannot assemble");
    await admitVerifiedSourceContents("source-b", files.slice(2));
    assertEquals(hasVerifiedSourceContents("source-b"), false, "oversized content is not stored");
  });

  it("forgets the least recently verified source beyond its bound", async () => {
    resetSourceContentStore({ maxSources: 1 });
    const files = await sourceFiles({ "a.ts": "a" });

    await admitVerifiedSourceContents("source-a", files);
    await admitVerifiedSourceContents("source-b", files);

    assertEquals(hasVerifiedSourceContents("source-a"), false);
    assertEquals(hasVerifiedSourceContents("source-b"), true);
  });

  it("never admits content that does not match its reported checksum", async () => {
    const files = [{
      path: "agents/assistant.ts",
      content: "export default 'tampered';",
      checksum: await sha256Hex("export default 'original';"),
    }];

    await admitVerifiedSourceContents("source-a", files);

    assertEquals(hasVerifiedSourceContents("source-a"), false);
    assertEquals(
      assembleSourceListing("source-a", [{ path: files[0]!.path, checksum: files[0]!.checksum }]),
      undefined,
    );
  });

  it("assembles nothing when a listed file has no checksum", async () => {
    const files = await sourceFiles({ "agents/assistant.ts": "export default {};" });
    await admitVerifiedSourceContents("source-a", files);

    assertEquals(hasVerifiedSourceContents("source-a"), true);
    assertEquals(assembleSourceListing("source-a", [{ path: "agents/assistant.ts" }]), undefined);
  });

  it("assembles empty files and copies listing metadata", async () => {
    const files = await sourceFiles({ "empty.ts": "", "agents/assistant.ts": "export {};" });
    await admitVerifiedSourceContents("source-a", files);

    const assembled = assembleSourceListing("source-a", [
      { path: "renamed.ts", checksum: files[0]!.checksum, size: 0 },
    ]);
    assertEquals(assembled, [
      { path: "renamed.ts", checksum: files[0]!.checksum, size: 0, content: "" },
    ]);
  });
});
