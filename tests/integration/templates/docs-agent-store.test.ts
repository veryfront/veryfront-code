import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { clearEmbeddingProviders } from "#veryfront/embedding/resolve.ts";
import { ensureBuiltinLLMProviders } from "#veryfront/extensions/builtin-extensions.ts";
import { store } from "../../../templates/files/docs-agent/store.ts";

const ENV_KEYS = [
  "VERYFRONT_API_TOKEN",
  "VERYFRONT_PROJECT_SLUG",
  "VERYFRONT_DEFAULT_EMBEDDING_MODEL",
  "VERYFRONT_RAG_BACKEND",
];

function clearTestEnv(): void {
  for (const key of ENV_KEYS) deleteEnv(key);
}

/** Search the starter's store and report the embedding request and the model the search names. */
async function searchStarterStore() {
  const embeddingPaths: string[] = [];
  let searchedModel: unknown;
  await withMockFetch(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/search")) {
        searchedModel = (await request.json()).model;
        return Response.json({ data: [] });
      }
      embeddingPaths.push(pathname);
      return pathname.endsWith(":embedContent")
        ? Response.json({ embedding: { values: Array.from({ length: 3072 }, () => 0.1) } })
        : Response.json({
          object: "list",
          model: "text-embedding-3-small",
          data: [{
            object: "embedding",
            index: 0,
            embedding: Array.from({ length: 1536 }, () => 0.1),
          }],
          usage: { prompt_tokens: 1, total_tokens: 1 },
        });
    },
    async () => {
      await store.search("refund policy");
    },
  );
  return { embeddingPaths, searchedModel };
}

describe("docs-agent starter store", () => {
  beforeEach(() => {
    clearTestEnv();
    setEnv("VERYFRONT_API_TOKEN", "vf_test_cloud");
    setEnv("VERYFRONT_PROJECT_SLUG", "cloud-project");
    ensureBuiltinLLMProviders();
  });
  afterEach(() => {
    clearTestEnv();
    clearEmbeddingProviders();
  });

  it("uses the configured default embedding model", async () => {
    setEnv("VERYFRONT_DEFAULT_EMBEDDING_MODEL", "openai/text-embedding-3-small");
    assertEquals(await searchStarterStore(), {
      embeddingPaths: ["/ai/v1/embeddings"],
      searchedModel: { name: "text-embedding-3-small", provider: "openai" },
    });
  });

  it("keeps the built-in model without a configured default", async () => {
    assertEquals(await searchStarterStore(), {
      embeddingPaths: ["/ai/v1beta/models/gemini-embedding-001:embedContent"],
      searchedModel: { name: "gemini-embedding-001", provider: "google" },
    });
  });
});
