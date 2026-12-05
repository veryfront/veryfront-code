import {
  createOpenAIProviderEmbedding,
  createOpenAIProviderModel,
  createOpenAIProviderResponses,
} from "@veryfront/ext-llm-openai";

import type { EmbeddingRuntime, ModelRuntime } from "#veryfront/provider/types.ts";

interface VeryfrontCloudOpenAIConfig {
  apiToken: string;
  baseURL: string;
  openAIChatCompletionsOnlyReason?: string;
  openAIChatReasoningWithFunctionTools?: boolean;
  openAIChatPreserveSystemMessages?: boolean;
  openAIChatDefaultReasoning?: false;
  openAITransport?: "chat-completions" | "responses";
  fetch: typeof globalThis.fetch;
}

export function createVeryfrontCloudOpenAIModel(
  modelId: string,
  config: VeryfrontCloudOpenAIConfig,
): ModelRuntime {
  return createOpenAIProviderModel(modelId, {
    credential: config.apiToken,
    baseURL: config.baseURL,
    name: "veryfront-cloud",
    providerName: "veryfront-cloud",
    openAIChatCompletionsOnlyReason: config.openAIChatCompletionsOnlyReason,
    openAIChatReasoningWithFunctionTools: config.openAIChatReasoningWithFunctionTools,
    openAIChatPreserveSystemMessages: config.openAIChatPreserveSystemMessages,
    ...(config.openAIChatDefaultReasoning === false ? { openAIChatDefaultReasoning: false } : {}),
    openAITransport: config.openAITransport,
    fetch: config.fetch,
  });
}

export function createVeryfrontCloudOpenAIResponsesModel(
  modelId: string,
  config: VeryfrontCloudOpenAIConfig,
): ModelRuntime {
  return createOpenAIProviderResponses(modelId, {
    credential: config.apiToken,
    baseURL: config.baseURL,
    name: "veryfront-cloud",
    providerName: "veryfront-cloud",
    fetch: config.fetch,
  });
}

export function createVeryfrontCloudOpenAIEmbeddingModel(
  modelId: string,
  config: VeryfrontCloudOpenAIConfig,
): EmbeddingRuntime {
  return createOpenAIProviderEmbedding(modelId, {
    credential: config.apiToken,
    baseURL: config.baseURL,
    name: "veryfront-cloud",
    fetch: config.fetch,
  });
}
