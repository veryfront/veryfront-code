import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { __runWithOutboundFetchTransportForTests } from "#veryfront/security/http/outbound-fetch.ts";
import {
  createProjectRunInferenceEmbeddingModel,
  runWithProjectRunInferenceCredential,
} from "#veryfront/agent/runtime/project-run-inference-credential.ts";

const model = "veryfront-cloud/ollama/nomic-embed-text";
const origin = "http://127.0.0.1:11434";
const env = {
  APP_ENVIRONMENT: "local",
  KNOWLEDGE_LOCAL_EMBEDDING_MODEL: "ollama/nomic-embed-text",
  VERYFRONT_PUBLIC_API_BASE_URL: "https://localhost:9000",
  VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS: origin,
};
const resolve = () =>
  createProjectRunInferenceEmbeddingModel(model, { purpose: "knowledge-index" });
const credential = () => {
  throw new Error("local indexing must not request gateway credentials");
};

describe("local Knowledge document embeddings", () => {
  it("only resolves in a signed scope and revokes retained models", () =>
    withEnv(env, async () => {
      assertEquals(resolve(), undefined);
      const runtime = await runWithProjectRunInferenceCredential(credential, () =>
        Promise.resolve(resolve()));
      assertExists(runtime);
      assertEquals(runtime.provider, "ollama");
      await assertRejects(
        async () =>
          await runtime.doEmbed({ values: ["report"] }),
        TypeError,
        "no longer active",
      );
    }));
  for (
    const overrides of [
      { APP_ENVIRONMENT: "production" },
      { KNOWLEDGE_LOCAL_EMBEDDING_MODEL: "" },
      { VERYFRONT_PUBLIC_API_BASE_URL: "https://example.test" },
    ]
  ) {
    it(
      "refuses a different " + Object.keys(overrides)[0],
      () =>
        withEnv({ ...env, ...overrides }, async () => {
          await assertRejects(
            () => runWithProjectRunInferenceCredential(credential, async () => resolve()),
            Error,
            "not supported",
          );
        }),
    );
  }
  it("does not enable the model for other callers", () =>
    withEnv(env, async () => {
      await assertRejects(
        () =>
          runWithProjectRunInferenceCredential(
            credential,
            async () => createProjectRunInferenceEmbeddingModel(model),
          ),
        Error,
        "not supported",
      );
    }));
  it("sends only prefixed document text and checks the response", () =>
    withEnv(env, async () => {
      const vector = Array(768).fill(0.25);
      let response: unknown = { model: "nomic-embed-text:latest", embeddings: [vector] };
      await __runWithOutboundFetchTransportForTests({
        fetch: async (input, init) => {
          const request = new Request(input, init);
          assertEquals(request.url, origin + "/api/embed");
          assertEquals(request.headers.get("authorization"), null);
          assertEquals(request.headers.get("x-token"), null);
          assertEquals(await request.json(), {
            model: "nomic-embed-text:latest",
            input: ["search_document: report"],
            truncate: false,
          });
          return Response.json(response);
        },
      }, () =>
        runWithProjectRunInferenceCredential(credential, async () => {
          const runtime = resolve();
          assertExists(runtime);
          const embed = async () => await runtime.doEmbed({ values: ["report"] });
          assertEquals((await embed()).embeddings, [vector]);
          for (const bad of [[], [vector, vector], [[1]], [[...vector.slice(1), "x"]]]) {
            response = { model: "nomic-embed-text:latest", embeddings: bad };
            await assertRejects(embed, Error, "Invalid local Knowledge");
          }
          response = { model: "other", embeddings: [vector] };
          await assertRejects(embed, Error, "Invalid local Knowledge");
          await assertRejects(
            async () =>
              await runtime.doEmbed({ values: ["report"], abortSignal: AbortSignal.abort() }),
            DOMException,
          );
        }));
    }));
});
