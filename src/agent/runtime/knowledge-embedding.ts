import { getHostBootEnv } from "#veryfront/platform/compat/process/env.ts";
import type { EmbeddingRuntime } from "#veryfront/provider/types.ts";
import { createOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";

const origin = "http://127.0.0.1:11434";
const model = "nomic-embed-text:latest";

function isVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === 768 && value.every(Number.isFinite);
}

/** Document side of the local Knowledge index. Never forward a signed run credential. */
export function localKnowledgeEmbeddingModel(
  apiBaseUrl: string,
  assertActive: () => void,
): EmbeddingRuntime | undefined {
  if (
    getHostBootEnv("APP_ENVIRONMENT") !== "local" ||
    getHostBootEnv("KNOWLEDGE_LOCAL_EMBEDDING_MODEL") !== "ollama/nomic-embed-text" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(new URL(apiBaseUrl).hostname)
  ) return undefined;

  const send = createOriginBoundOutboundFetch(origin);
  return {
    specificationVersion: "v2",
    provider: "ollama",
    modelId: "nomic-embed-text",
    maxEmbeddingsPerCall: 16,
    supportsParallelCalls: false,
    async doEmbed({ values, abortSignal }) {
      assertActive();
      abortSignal?.throwIfAborted();
      const timeout = AbortSignal.timeout(30_000);
      const response = await send(origin + "/api/embed", {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        signal: abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout,
        body: JSON.stringify({
          model,
          input: values.map((text) => "search_document: " + text),
          truncate: false,
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Local Knowledge embedding request failed");
      }
      const payload: unknown = await response.json();
      assertActive();
      abortSignal?.throwIfAborted();
      if (
        !payload || typeof payload !== "object" || !("model" in payload) ||
        payload.model !== model ||
        !("embeddings" in payload) || !Array.isArray(payload.embeddings) ||
        payload.embeddings.length !== values.length || !payload.embeddings.every(isVector)
      ) {
        throw new Error("Invalid local Knowledge embedding response");
      }
      return { embeddings: payload.embeddings };
    },
  };
}
