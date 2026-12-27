import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { exists, withTempDir } from "#veryfront/testing/deno-compat.ts";
import { join } from "#veryfront/compat/path";
import { mkdir, readTextFile, realPath, writeTextFile } from "#veryfront/platform/compat/fs.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { VeryfrontError } from "#veryfront/errors";
import {
  __disableHostRagStoreForTests,
  createHostRagStore,
  enableHostRagStore,
  type HostRagSearchOptions,
  type HostRagStoreCall,
  type HostRagStoreConfig,
  runWithRagStoreProjectDir,
} from "#veryfront/embedding/host-rag-store.ts";
import {
  __resetHostRagStoresForTests,
  runHostRagStoreCall,
} from "#veryfront/embedding/host-rag-store-executor.ts";
import { ragStore } from "#veryfront/embedding/rag-store.ts";
import {
  clearEmbeddingProviders,
  registerEmbeddingProvider,
} from "#veryfront/embedding/resolve.ts";

const CONFIG: HostRagStoreConfig = { model: "test/demo", storagePath: "data/index.json" };

function registerTestEmbeddingProvider(beforeEmbed?: () => void | Promise<void>): void {
  registerEmbeddingProvider("test", () =>
    ({
      specificationVersion: "v2",
      provider: "test",
      modelId: "test/demo",
      maxEmbeddingsPerCall: undefined,
      supportsParallelCalls: true,
      async doEmbed({ values }: { values: string[] }) {
        await beforeEmbed?.();
        return await Promise.resolve({
          embeddings: values.map((value) => {
            const vector = Array.from({ length: 8 }, () => 1);
            vector[0] = value.length;
            return vector;
          }),
          usage: { tokens: 0 },
          rawResponse: undefined,
          warnings: [],
        });
      },
    }) as never);
}

async function withProject(fn: (projectDir: string, root: string) => Promise<void>): Promise<void> {
  await withTempDir(async (tempDir) => {
    const root = await realPath(tempDir);
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });
    await fn(projectDir, root);
  });
}

/** A worker-side store whose bridge is the host executor for `projectDir`. */
function bridgedStore(projectDir: string, config: HostRagStoreConfig = CONFIG) {
  const calls: HostRagStoreCall[] = [];
  const store = createHostRagStore(config, (call) => {
    calls.push(call);
    // Calls cross the worker boundary as structured data.
    return runHostRagStoreCall(projectDir, structuredClone(call));
  });
  return { store, calls };
}

/**
 * A worker-side store whose host runs `afterList` each time it has listed the
 * documents, as another request's write would land between two host calls.
 */
function bridgedStoreWithWriteAfterList(
  projectDir: string,
  afterList: (listing: number) => Promise<void>,
) {
  let listings = 0;
  return createHostRagStore(CONFIG, async (call) => {
    const result = await runHostRagStoreCall(projectDir, structuredClone(call));
    if (call.operation === "listDocuments") await afterList(++listings);
    return result;
  });
}

function hostCall(projectDir: string, operation: string, args: unknown[], signal?: AbortSignal) {
  return runHostRagStoreCall(projectDir, { config: CONFIG, operation, args }, signal);
}

async function storedEmbeddingLengths(projectDir: string): Promise<number[]> {
  const stored = JSON.parse(await readTextFile(join(projectDir, "data", "index.json"))) as {
    chunks: Array<{ embedding: number[] }>;
  };
  return stored.chunks.map((chunk) => chunk.embedding.length);
}

async function expectRefused(projectDir: string, config: unknown, operation = "listDocuments") {
  const result = await runHostRagStoreCall(projectDir, { config, operation, args: [] });
  assert(!result.ok, "the call must be refused");
  assertEquals(result.error.slug, "invalid-argument");
}

describe("host RAG store for project workers", () => {
  afterEach(() => {
    __disableHostRagStoreForTests();
    __resetHostRagStoresForTests();
    clearEmbeddingProviders();
  });

  it("runs every store operation inside the project directory", async () => {
    await withProject(async (projectDir) => {
      registerTestEmbeddingProvider();
      const { store } = bridgedStore(projectDir);

      assertEquals(await store.listDocuments(), []);
      const id = await store.ingest("Guide", "How to deploy the service.", {
        source: "upload:guide.txt",
        type: "txt",
        size: 26,
      });
      assert(await exists(join(projectDir, "data", "index.json")));

      const documents = await store.listDocuments();
      assertEquals(documents.map((document) => document.title), ["Guide"]);
      assertEquals(documents[0]?.id, id);

      const results = await store.search("deploy", { topK: 3 });
      assertEquals(results.map((result) => result.title), ["Guide"]);

      await store.refreshDocument?.(id, "Updated text.", { title: "Guide v2" });
      assertEquals((await store.listDocuments()).map((document) => document.title), ["Guide v2"]);

      await store.removeDocument(id);
      assertEquals(await store.listDocuments(), []);
    });
  });

  it("indexes the project's content directory with project-relative sources", async () => {
    await withProject(async (projectDir) => {
      await mkdir(join(projectDir, "content"), { recursive: true });
      await writeTextFile(join(projectDir, "content", "intro.md"), "# Intro\n\nWelcome.");
      const { store } = bridgedStore(projectDir, { ...CONFIG, contentDir: "content" });

      await store.indexContentDir();

      const documents = await store.listDocuments();
      assertEquals(documents.map((document) => [document.title, document.source]), [
        ["intro", "content/intro.md"],
      ]);
    });
  });

  it("applies a document filter before ranking by sending its decisions", async () => {
    await withProject(async (projectDir) => {
      registerTestEmbeddingProvider();
      const { store, calls } = bridgedStore(projectDir);
      const publicId = await store.ingest("Public", "Deploy notes for everyone.");
      const privateId = await store.ingest("Private", "Deploy notes for admins.");

      const results = await store.search("deploy", {
        topK: 1,
        filterDocument: (document) => document.title === "Public",
      });

      assertEquals(results.map((result) => result.title), ["Public"]);
      const search = calls.findLast((call) => call.operation === "search");
      const options = search?.args[1] as HostRagSearchOptions;
      assertEquals(options.topK, 1);
      assertEquals(
        options.evaluatedDocuments?.map((document) => [document.id, document.admitted]),
        [[publicId, true], [privateId, false]],
      );
    });
  });

  it("does not return a document that changed after the filter evaluated it", async () => {
    await withProject(async (projectDir) => {
      registerTestEmbeddingProvider();
      const { store: writer } = bridgedStore(projectDir);
      const id = await writer.ingest("Notes", "Deploy notes for everyone.", {
        source: "public/notes.txt",
      });
      const store = bridgedStoreWithWriteAfterList(projectDir, async (listing) => {
        if (listing !== 1) return;
        await writer.refreshDocument?.(id, "Deploy notes for admins only.", {
          source: "private/notes.txt",
        });
      });

      const results = await store.search("deploy", {
        filterDocument: (document) => document.source.startsWith("public/"),
      });

      assertEquals(results, []);
    });
  });

  it("evaluates a document added while a filtered search was running", async () => {
    await withProject(async (projectDir) => {
      registerTestEmbeddingProvider();
      const { store: writer } = bridgedStore(projectDir);
      await writer.ingest("First", "Deploy notes, part one.", { source: "public/one.txt" });
      const store = bridgedStoreWithWriteAfterList(projectDir, async (listing) => {
        if (listing !== 1) return;
        await writer.ingest("Second", "Deploy notes, part two.", { source: "public/two.txt" });
        await writer.ingest("Hidden", "Deploy notes, hidden.", { source: "private/three.txt" });
      });

      const results = await store.search("deploy", {
        filterDocument: (document) => document.source.startsWith("public/"),
      });

      assertEquals(results.map((result) => result.title).sort(), ["First", "Second"]);
    });
  });

  it("fails a filtered search when documents change on every evaluation", async () => {
    await withProject(async (projectDir) => {
      registerTestEmbeddingProvider();
      const { store: writer } = bridgedStore(projectDir);
      const id = await writer.ingest("Notes", "Deploy notes.", { source: "public/notes.txt" });
      let listings = 0;
      const store = bridgedStoreWithWriteAfterList(projectDir, async (listing) => {
        listings = listing;
        await writer.refreshDocument?.(id, "Deploy notes.", { title: `Notes ${listing}` });
      });

      const error = await assertRejects(
        () => store.search("deploy", { filterDocument: () => true }),
        VeryfrontError,
      );

      assertEquals((error as VeryfrontError).slug, "rag-store-unavailable");
      assertEquals(listings, 3);
    });
  });

  it("refuses chunk options that would expand a document on the host", async () => {
    await withProject(async (projectDir) => {
      for (
        const chunkOptions of [
          { maxChars: 1, overlap: 2000, separators: [""] },
          { maxChars: 1 },
          { maxChars: 1000, overlap: 501 },
          { overlap: 1001 },
          { maxChars: 2000.5 },
          { overlap: -1 },
          { separators: "\n" },
          { separators: Array.from({ length: 17 }, () => " ") },
          { pageMarkers: "yes" },
          "small",
        ]
      ) {
        await expectRefused(projectDir, { ...CONFIG, chunkOptions });
      }
      assert(!(await exists(join(projectDir, "data", "index.json"))));

      const config = { ...CONFIG, chunkOptions: { maxChars: 100, separators: [""] } };
      const text = "x".repeat(2_000);
      const ingested = await runHostRagStoreCall(projectDir, {
        config,
        operation: "ingest",
        args: ["Doc", text],
      });
      assert(ingested.ok);
      const stored = JSON.parse(await readTextFile(join(projectDir, "data", "index.json"))) as {
        chunks: Array<{ text: string }>;
      };
      const chunkedChars = stored.chunks.reduce((total, chunk) => total + chunk.text.length, 0);
      assert(chunkedChars <= 2 * text.length, `chunks hold ${chunkedChars} characters`);
    });
  });

  it("refuses document decisions that are not structured data", async () => {
    await withProject(async (projectDir) => {
      for (
        const evaluatedDocuments of [
          "all",
          [{ id: "a", fingerprint: "{}" }],
          [{ id: "a", fingerprint: 1, admitted: true }],
          [{ id: 1, fingerprint: "{}", admitted: true }],
        ]
      ) {
        const result = await hostCall(projectDir, "search", ["deploy", { evaluatedDocuments }]);
        assert(!result.ok, "the search must be refused");
        assertEquals(result.error.slug, "invalid-argument");
      }
    });
  });

  it("persists nothing for a call whose signal has aborted", async () => {
    await withProject(async (projectDir) => {
      const cancelled = new AbortController();
      registerTestEmbeddingProvider(() => cancelled.abort());
      assert((await hostCall(projectDir, "ingest", ["Doc", "Deploy notes."])).ok);

      // The request ends while the host is computing embeddings for its search.
      const search = await hostCall(projectDir, "search", ["deploy"], cancelled.signal);
      const ingest = await hostCall(projectDir, "ingest", ["Late", "text"], cancelled.signal);

      assert(!search.ok, "a cancelled search must fail");
      assert(!ingest.ok, "a call made after cancellation must fail");
      assertEquals(await storedEmbeddingLengths(projectDir), [0]);
      const listed = await hostCall(projectDir, "listDocuments", []);
      assert(listed.ok);
      assertEquals((listed.value as Array<{ title: string }>).map((doc) => doc.title), ["Doc"]);
    });
  });

  it("rebuilds the store's error in the worker", async () => {
    await withProject(async (projectDir) => {
      const { store } = bridgedStore(projectDir);
      const error = await assertRejects(
        () => store.ingest("Doc", "text", { size: -1 }),
        VeryfrontError,
      );
      assertEquals((error as VeryfrontError).slug, "invalid-argument");
    });
  });

  it("refuses paths and calls that leave the project or are not structured data", async () => {
    await withProject(async (projectDir, root) => {
      await expectRefused(projectDir, { ...CONFIG, storagePath: "../outside/index.json" });
      await expectRefused(projectDir, { ...CONFIG, storagePath: join(root, "outside.json") });
      await expectRefused(projectDir, { ...CONFIG, storagePath: "data/../../outside.json" });
      await expectRefused(projectDir, { ...CONFIG, storagePath: "" });
      await expectRefused(projectDir, { ...CONFIG, contentDir: "../outside" });
      await expectRefused(projectDir, { ...CONFIG, contentDir: root });
      await expectRefused(projectDir, { storagePath: "data/index.json" });
      await expectRefused(projectDir, CONFIG, "deleteEverything");
      await expectRefused(projectDir, "not a config");
      assert(!(await runHostRagStoreCall("relative/project", { config: CONFIG })).ok);
      assert(!(await runHostRagStoreCall(projectDir, null)).ok);
      assert(!(await exists(join(root, "outside"))));
      assert(!(await exists(join(root, "outside.json"))));
    });
  });

  it("refuses a store directory that a symbolic link carries outside the project", {
    ignore: !isDeno,
  }, async () => {
    await withProject(async (projectDir, root) => {
      const outside = join(root, "outside");
      await mkdir(outside, { recursive: true });
      // @ts-ignore - Deno global
      await Deno.symlink(outside, join(projectDir, "data"));

      const result = await runHostRagStoreCall(projectDir, {
        config: CONFIG,
        operation: "ingest",
        args: ["Doc", "text"],
      });

      assert(!result.ok);
      assertEquals(result.error.slug, "invalid-argument");
      assert(!(await exists(join(outside, "index.json"))));
    });
  });

  it("routes ragStore to the host only when the bridge is enabled", async () => {
    await withProject(async (projectDir) => {
      const calls: HostRagStoreCall[] = [];
      enableHostRagStore((call) => {
        calls.push(call);
        return runHostRagStoreCall(projectDir, structuredClone(call));
      });
      const store = ragStore({ model: "test/demo", storagePath: "data/index.json" });

      await store.ingest("Doc", "Stored by the host.");

      assertEquals(calls.map((call) => call.operation), ["ingest"]);
      assert(await exists(join(projectDir, "data", "index.json")));
    });
  });

  it("anchors a relative store path to the scoped project directory", async () => {
    await withTempDir(async (tempDir) => {
      const root = await realPath(tempDir);
      const store = ragStore({ model: "test/demo", storagePath: "data/index.json" });

      for (const project of ["a", "b"]) {
        await runWithRagStoreProjectDir(
          join(root, project),
          () => store.ingest(`Doc ${project}`, "text"),
        );
      }

      for (const project of ["a", "b"]) {
        const titles = await runWithRagStoreProjectDir(
          join(root, project),
          async () => (await store.listDocuments()).map((document) => document.title),
        );
        assertEquals(titles, [`Doc ${project}`]);
        assert(await exists(join(root, project, "data", "index.json")));
      }
    });
  });
});
