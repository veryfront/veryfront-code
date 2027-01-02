import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { exists } from "#veryfront/platform/compat/fs.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import { MAX_CLOUD_RAG_STORE_CALLS_PER_REQUEST } from "#veryfront/embedding/host-cloud-rag-store-executor.ts";
import {
  __disableHostRagStoreForTests,
  enableHostRagStore,
  HOST_RAG_STORE_SERVICE,
  type HostRagStoreCall,
} from "#veryfront/embedding/host-rag-store.ts";
import type { HostRagStoreResult } from "#veryfront/embedding/host-rag-store-executor.ts";
import { createProjectHostServices } from "#veryfront/embedding/project-host-services.ts";
import { knowledge } from "#veryfront/knowledge/knowledge.ts";
import { ragStore } from "#veryfront/embedding/rag-store.ts";
import { clearEmbeddingProviders } from "#veryfront/embedding/resolve.ts";
import type { RagDocumentScope, RagStoreConfig } from "#veryfront/embedding/types.ts";
import {
  createFakeCloudRagApi,
  type FakeCloudRagApiOptions,
  type FakeCloudRequest,
  fakeDocument,
  type FakeMatch,
} from "../../_helpers/fake-cloud-rag-api.ts";

const MATCHES = {
  "project-a": [
    { documentId: "doc-1", title: "Handbook", text: "Open at nine." },
    { documentId: "doc-2", title: "Salaries", text: "Private." },
  ],
};
const HOST_ENV = {
  VERYFRONT_API_TOKEN: "host-token",
  VERYFRONT_PROJECT_SLUG: "host-project",
  OPENAI_API_KEY: "host-openai-key",
  GOOGLE_API_KEY: "host-google-key",
};
const SCOPE: RagDocumentScope = {
  version: 1,
  path_flavor: "posix",
  include_all: false,
  includes: ["guides/**"],
  excludes: [],
  content_dir: "content",
  resolved_content_dir: "content",
};

type Service = (call: unknown, signal?: AbortSignal) => Promise<HostRagStoreResult>;

function inProject<T>(fn: () => T, slug = "project-a", token = "project-token"): T {
  let value!: T;
  void runWithRequestContext({ projectSlug: slug, token, branch: "draft" }, () => {
    value = fn();
    return Promise.resolve();
  });
  return value;
}

function hostedService(): Service {
  const service = createProjectHostServices("/srv/shared", false)[HOST_RAG_STORE_SERVICE]!;
  return async (call, signal = new AbortController().signal) =>
    await service(structuredClone(call), { signal }) as HostRagStoreResult;
}

/** Run worker-side store code whose bridge is the service of one hosted request. */
async function withHostedStore(
  options: FakeCloudRagApiOptions,
  config: RagStoreConfig,
  fn: (store: ReturnType<typeof ragStore>, calls: HostRagStoreCall[]) => Promise<void>,
) {
  const api = createFakeCloudRagApi(options);
  await withMockFetch(api.fetch, async () => {
    const service = inProject(hostedService);
    const calls: HostRagStoreCall[] = [];
    enableHostRagStore((call) => {
      calls.push(call);
      return service(call);
    });
    await fn(ragStore(config), calls);
  });
  return api;
}

function call(config: Record<string, unknown>, operation = "search", args: unknown[] = ["hours"]) {
  return { config: { model: "local/x", ...config }, operation, args };
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { detail?: string }).detail ?? error);
  }
  throw new Error("the call must be refused");
}

describe("cloud RAG store for hosted project workers", () => {
  afterEach(() => {
    __disableHostRagStoreForTests();
    clearEmbeddingProviders();
    for (const name of Object.keys(HOST_ENV)) deleteEnv(name);
  });

  it("searches with the request's project, token, branch and the cloud default model", async () => {
    const api = await withHostedStore(
      { matches: MATCHES, documentsNeedingRebuild: 2 },
      { storagePath: "data/index.json", contentDir: "content" },
      async (store) => {
        const results = await store.search("hours", { topK: 1 });
        assertEquals([...results].map((result) => result.title), ["Handbook"]);
        assertEquals(results.documentsNeedingRebuild, 2);
      },
    );

    assertEquals(
      new Set(api.requests.map((request) => request.credential)),
      new Set(["project-token"]),
    );
    const search = api.requests.at(-1)!;
    assertStringIncludes(search.path, "/projects/project-a/branches/draft/search");
    assertEquals(search.body?.model, { provider: "google", name: "gemini-embedding-001" });
  });

  it("uses the configured model, cloudModel and branch", async () => {
    for (
      const [config, name] of [
        [
          { model: "veryfront-cloud/openai/text-embedding-3-small", branch: "other" },
          "text-embedding-3-small",
        ],
        [
          { cloudModel: "veryfront-cloud/openai/text-embedding-3-large", branch: "other" },
          "text-embedding-3-large",
        ],
        [{ backend: "veryfront-cloud", branch: "other" }, "gemini-embedding-001"],
      ] as Array<[RagStoreConfig, string]>
    ) {
      const api = await withHostedStore({ matches: MATCHES }, config, async (store) => {
        assertEquals((await store.search("hours")).length, 2);
      });
      const search = api.requests.at(-1)!;
      assertEquals((search.body!.model as { name: string }).name, name);
      assertStringIncludes(search.path, "/branches/other/search");
    }
  });

  it("keeps upstream response details out of worker errors", async () => {
    await withMockFetch(() =>
      Promise.resolve(
        new Response("private response", {
          status: 503,
          statusText: "private reason",
        }),
      ), async () => {
      const result = await inProject(hostedService)(call({}, "listDocuments"));
      assert(!result.ok);
      assertEquals(result.error.detail, "Veryfront Cloud RAG request failed (503).");
    });
  });

  it("never uses the host's own token, project or cloud context", async () => {
    for (const [name, value] of Object.entries(HOST_ENV)) setEnv(name, value);
    const api = createFakeCloudRagApi({ matches: MATCHES });
    await withMockFetch(api.fetch, async () => {
      const services = [
        hostedService(),
        inProject(hostedService, "project-a", ""),
        inProject(hostedService, "", "project-token"),
      ];
      for (const service of services) {
        for (const operation of ["search", "indexContentDir", "listDocuments"]) {
          const result = await service(call({ contentDir: "content" }, operation));
          assert(!result.ok);
          assertEquals(result.error.slug, "rag-store-unavailable");
        }
      }
      assertEquals(api.requests, []);

      const scoped = inProject(() =>
        runWithVeryfrontCloudContext(
          { apiBaseUrl: "https://elsewhere.example", apiToken: "scoped-token" },
          hostedService,
        )
      );
      assert((await scoped(call({}))).ok);
    });
    assertEquals(
      new Set(api.requests.map((request) => request.credential)),
      new Set(["project-token"]),
    );
  });

  it("refuses a model that would use a key of the host", async () => {
    for (const [name, value] of Object.entries(HOST_ENV)) setEnv(name, value);
    const api = createFakeCloudRagApi({ matches: MATCHES });
    await withMockFetch(api.fetch, async () => {
      const service = inProject(hostedService);
      for (
        const model of ["openai/text-embedding-3-small", "google/text-embedding-004", "local/x"]
      ) {
        for (const configured of [{ model }, { cloudModel: model }]) {
          const result = await service(call({ requested: { backend: "auto", ...configured } }));
          assert(!result.ok);
          assertStringIncludes(result.error.detail, "veryfront-cloud/");
        }
      }
    });
    assertEquals(api.requests, []);
  });

  it("keeps the projects of concurrent requests apart", async () => {
    const api = createFakeCloudRagApi({
      matches: {
        "project-a": [{ documentId: "a", title: "A", text: "a" }],
        "project-b": [{ documentId: "b", title: "B", text: "b" }],
      },
    });
    await withMockFetch(api.fetch, async () => {
      const a = inProject(hostedService, "project-a", "token-a");
      const b = inProject(hostedService, "project-b", "token-b");
      const answers = await Promise.all([a(call({})), b(call({})), a(call({})), b(call({}))]);
      assertEquals(
        answers.map((answer) =>
          answer.ok && (answer.value as { results: { title: string }[] }).results[0]!.title
        ),
        ["A", "B", "A", "B"],
      );
    });
    for (const { path, credential } of api.requests) {
      if (path.includes("/projects/")) {
        assertEquals(credential, path.includes("/project-a/") ? "token-a" : "token-b");
      }
    }
  });

  it("applies a document filter to the matches and sends the document scope", async () => {
    const api = await withHostedStore({ matches: MATCHES }, {}, async (store) => {
      const results = await store.search("hours", {
        topK: 5,
        filterDocument: (document) => document.title !== "Salaries",
        documentScope: SCOPE,
      });
      assertEquals([...results].map((result) => result.title), ["Handbook"]);
    });
    const search = api.requests.find(({ path }) => path.endsWith("/search"))!;
    assertEquals(search.body?.document_scope, SCOPE);
    assertEquals(search.body?.limit, 100);
  });

  it("keeps a document predicate independent from the configured path scope", async () => {
    const matches = {
      "project-a": [
        ...MATCHES["project-a"],
        { documentId: "content/guide.md", title: "Guide", text: "Indexed.", unlisted: true },
      ],
    };
    await withHostedStore({ matches }, {}, async (store) => {
      const filterDocument = (document: { title: string }) => document.title !== "Salaries";
      const titles = async (documentScope?: RagDocumentScope) =>
        [...await store.search("hours", { filterDocument, documentScope })].map(({ title }) =>
          title
        );
      assertEquals(await titles(), ["Handbook"]);
      assertEquals(await titles(SCOPE), ["Handbook"]);
      const scoped = knowledge({ scope: "**" });
      const hasGuide = (results: { title: string }[]) => results.some((x) => x.title === "Guide");
      assert(hasGuide(await scoped.search("hours")));
      assertEquals(await scoped.search("hours", { filterDocument: () => false }), []);
    });
  });

  describe("when documents change between the filter and the search", () => {
    const isPublic = (document: { title: string }) => !document.title.startsWith("Private");

    /** Search while `change` runs on the arrival of the first search request. */
    async function searchDuring(
      change: (matches: FakeMatch[], documents: Record<string, unknown>[]) => void,
      documentScope?: RagDocumentScope,
    ) {
      const matches: FakeMatch[] = [
        { documentId: "doc-1", title: "Handbook", text: "Open at nine." },
        { documentId: "content/guide.md", title: "Guide", text: "Indexed.", unlisted: true },
      ];
      let titles: string[] = [];
      let searches = 0;
      await withHostedStore(
        {
          matches: { "project-a": matches },
          onRequest: ({ path }, documents) => {
            if (path.endsWith("/search") && ++searches === 1) {
              change(matches, documents.get("project-a")!);
            }
          },
        },
        {},
        async (store) => {
          const results = await store.search("hours", { filterDocument: isPublic, documentScope });
          titles = results.map(({ title }) => title);
        },
      );
      return { titles, searches };
    }

    for (const documentScope of [undefined, SCOPE]) {
      const scoped = documentScope ? " with a scope" : "";

      it(`keeps only active parts when a refresh preserves the metadata${scoped}`, async () => {
        const part = ".veryfront/rag/documents/doc-1.refresh-new.part-2.txt";
        const matches: FakeMatch[] = [
          { documentId: "doc-1", title: "Handbook", text: "Old." },
        ];
        await withHostedStore(
          {
            matches: { "project-a": matches },
            onRequest: ({ path }, documents) => {
              if (!path.endsWith("/search") || matches.length > 1) return;
              matches.push({ ...matches[0]!, text: "Current.", filePath: part });
              documents.get("project-a")![0]!.metadata = {
                filePaths: [".veryfront/rag/documents/doc-1.refresh-new.txt", part],
                cleanupFilePaths: [".veryfront/rag/documents/doc-1.txt"],
              };
            },
          },
          {},
          async (store) => {
            const results = await store.search("hours", {
              filterDocument: isPublic,
              documentScope,
            });
            assertEquals(results.map(({ text }) => text), ["Current."]);
          },
        );
      });

      it(`evaluates a refreshed document again${scoped}`, async () => {
        const outcome = await searchDuring((matches, documents) => {
          matches[0] = { documentId: "doc-1", title: "Private plan", text: "Secret." };
          documents[0] = fakeDocument(matches[0]);
        }, documentScope);
        assertEquals(outcome, { titles: [], searches: 2 });
      });

      it(`evaluates an added document${scoped}`, async () => {
        for (const title of ["Private plan", "News"]) {
          const outcome = await searchDuring((matches, documents) => {
            const added = { documentId: "doc-2", title, text: "Added." };
            matches.push(added);
            documents.push(fakeDocument(added));
          }, documentScope);
          assertEquals(outcome, {
            titles: ["Handbook", ...(title === "News" ? ["News"] : [])],
            searches: 2,
          });
        }
      });

      it(`leaves out text that no listed document vouches for${scoped}`, async () => {
        const outcome = await searchDuring((matches) => {
          // An ingest and a refresh that have written text but not their record.
          matches.push(
            { documentId: "doc-2", title: "Private plan", text: "Secret.", uncommitted: true },
            { documentId: "doc-1", title: "Handbook", text: "Secret.", source: "private/plan" },
          );
        }, documentScope);
        assertEquals(outcome, { titles: ["Handbook"], searches: 1 });
      });
    }
  });

  describe("when the request is cancelled", () => {
    /** The mutations the API receives when `when` is the request that ends the call. */
    async function mutationsWhenCancelled(
      when: (request: FakeCloudRequest) => boolean,
      operation: string,
      args: unknown[],
    ): Promise<string[]> {
      const controller = new AbortController();
      const api = createFakeCloudRagApi({
        matches: MATCHES,
        onRequest: (request) => {
          if (when(request)) controller.abort();
        },
      });
      await withMockFetch(api.fetch, async () => {
        const result = await inProject(hostedService)(
          call({ requested: { backend: "auto" }, contentDir: "content" }, operation, args),
          controller.signal,
        );
        assert(controller.signal.aborted);
        // A committed operation that only had cleanup left still succeeds.
        if (!result.ok) assertStringIncludes(result.error.detail, "cancelled");
      });
      return api.requests
        .filter(({ method, path }) => method !== "GET" && !path.includes("/ai/"))
        .map(({ method, path }) =>
          `${method} ${/retrieval-documents|chunks$|embeddings$/.exec(path)?.[0]}`
        );
    }
    const isListing = ({ method, path }: FakeCloudRequest) =>
      method === "GET" && path.endsWith("/retrieval-documents");

    it("starts no mutation after it", async () => {
      assertEquals(await mutationsWhenCancelled(isListing, "removeDocument", ["doc-1"]), []);
      assertEquals(
        await mutationsWhenCancelled(isListing, "refreshDocument", ["doc-1", "New text"]),
        [],
      );
      assertEquals(await mutationsWhenCancelled(isListing, "indexContentDir", []), []);
      assertEquals(
        await mutationsWhenCancelled(({ path }) => path.includes("/ai/"), "ingest", ["T", "Text"]),
        [],
      );
    });

    it("removes what an unfinished write left behind", async () => {
      assertEquals(
        await mutationsWhenCancelled(
          ({ method, path }) => method === "POST" && path.endsWith("/chunks"),
          "ingest",
          ["Title", "Text"],
        ),
        ["POST chunks", "DELETE chunks"],
      );
    });

    it("finishes the cleanup of a committed write", async () => {
      assertEquals(
        await mutationsWhenCancelled(
          ({ method }) => method === "DELETE",
          "removeDocument",
          ["doc-1"],
        ),
        ["DELETE retrieval-documents", "DELETE chunks"],
      );
      assertEquals(
        await mutationsWhenCancelled(
          ({ method }) => method === "PUT",
          "refreshDocument",
          ["doc-1", "New text"],
        ),
        ["POST chunks", "POST embeddings", "PUT retrieval-documents", "DELETE chunks"],
      );
    });
  });

  it("indexes published content from the API, not from the host's disk", async () => {
    // This folder exists below the working directory, so a read of the host's disk would find it.
    const contentDir = "docs/guides";
    assert(await exists(`${contentDir}/build-a-rag-app.md`));
    await withHostedStore({}, { contentDir }, async (store) => {
      await store.indexContentDir();
      const documents = await store.listDocuments();
      assertEquals(documents.map((document) => document.source), ["content/guide.md"]);
    });
  });

  it("refuses options it cannot honor instead of dropping them", async () => {
    const service = inProject(hostedService);
    const requested = { backend: "auto" };
    const api = createFakeCloudRagApi({ matches: MATCHES });
    await withMockFetch(api.fetch, async () => {
      for (
        const invalidCall of [
          call({ requested: { backend: "local-json" } }),
          call({ requested: { backend: "other" } }),
          call({ requested, branch: 1 }),
          call({ requested, batchSize: 0 }),
          call({ requested, contentDir: "../other" }),
          call({ requested, contentDir: "/etc" }),
          call({ requested }, "search", ["x".repeat(100_001)]),
          call({ requested }, "search", ["hours", { documentScope: { ...SCOPE, version: 2 } }]),
          call({ requested }, "search", ["hours", { documentScope: { ...SCOPE, includes: [1] } }]),
          call({ requested }, "dropEverything"),
        ]
      ) {
        const result = await service(invalidCall);
        assert(!result.ok, JSON.stringify(invalidCall).slice(0, 200));
        assertEquals(result.error.slug, "invalid-argument");
      }
    });
    assertEquals(api.requests, []);
  });

  it("limits the store calls of one request and stops with it", async () => {
    const api = createFakeCloudRagApi();
    await withMockFetch(api.fetch, async () => {
      const service = inProject(hostedService);
      assert(!(await service(call({}), AbortSignal.abort())).ok);
      assertEquals(api.requests, []);
      for (let index = 0; index < MAX_CLOUD_RAG_STORE_CALLS_PER_REQUEST; index++) {
        assert((await service(call({}, "listDocuments", []))).ok);
      }
      const refused = await service(call({}, "listDocuments", []));
      assert(!refused.ok);
      assertStringIncludes(refused.error.detail, "at most");
      assert((await inProject(hostedService)(call({}, "listDocuments", []))).ok);
    });
  });

  it("says when the AI gateway refuses the request's credential", async () => {
    await withHostedStore({ embeddingStatus: 403 }, {}, async (store) => {
      const message = await rejection(store.search("hours"));
      assertStringIncludes(message, "refused to compute embeddings");
      assertEquals(message.includes("project-token"), false);
    });
  });

  it("refuses an explicit cloud backend for a local project", async () => {
    const service = createProjectHostServices("/srv/project", true)[HOST_RAG_STORE_SERVICE]!;
    const result = await service(
      call({ requested: { backend: "veryfront-cloud" } }),
      { signal: new AbortController().signal },
    ) as HostRagStoreResult;
    assert(!result.ok);
    assertStringIncludes(result.error.detail, "veryfront-cloud");
  });
});
