/**
 * @veryfront/ext-llm-openai — registers the OpenAI provider into the
 * core `LLMProviderRegistry`.
 *
 * @module extensions/ext-llm-openai
 */

import type { ExtensionFactory } from "veryfront/extensions";
import type { LLMProviderRegistry } from "veryfront/extensions/llm";
import { LLMProviderRegistryName } from "veryfront/extensions/llm";
import { OpenAIProvider } from "./openai-provider.ts";

const trustedOpenAIProvider = new OpenAIProvider();

/** @internal Framework-owned factories captured before project code can replace provider methods. */
export const createOpenAIProviderModel: OpenAIProvider["createModel"] = trustedOpenAIProvider
  .createModel.bind(
    trustedOpenAIProvider,
  );
export const createOpenAIProviderEmbedding: OpenAIProvider["createEmbedding"] =
  trustedOpenAIProvider.createEmbedding.bind(
    trustedOpenAIProvider,
  );
export const createOpenAIProviderResponses: OpenAIProvider["createResponses"] =
  trustedOpenAIProvider.createResponses.bind(
    trustedOpenAIProvider,
  );
export const createOpenAIProviderDecisions: OpenAIProvider["createDecisions"] =
  trustedOpenAIProvider.createDecisions.bind(
    trustedOpenAIProvider,
  );

const extOpenAI: ExtensionFactory = () => {
  const provider = new OpenAIProvider();
  let registry: LLMProviderRegistry | undefined;
  let registeredProvider = false;
  return {
    name: "ext-llm-openai",
    version: "0.1.0",
    contracts: {
      provides: ["LLMProvider:openai"],
      requires: [LLMProviderRegistryName],
    },
    capabilities: [],
    setup(ctx) {
      registry = ctx.require<LLMProviderRegistry>(LLMProviderRegistryName);
      registeredProvider = !registry.has(provider.id);
      registry.register(provider);
      ctx.provide("LLMProvider:openai", registry.get(provider.id) ?? provider);
      ctx.logger.debug("[ext-llm-openai] OpenAI provider registered");
    },
    teardown() {
      if (registeredProvider) registry?.unregister(provider.id);
      registeredProvider = false;
      registry = undefined;
    },
  };
};

export default extOpenAI;
export { OpenAIProvider };
