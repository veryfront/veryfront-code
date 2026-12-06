/**
 * Contract interface for LLM provider extensions.
 *
 * A single `LLMProviderRegistry` impl lives in the contract registry under
 * {@link LLMProviderRegistryName}. Each provider extension resolves the
 * registry in its `setup()` and calls `registry.register(provider)`.
 * Core consumers (model-registry, veryfront-cloud) resolve the registry
 * and dispatch on provider id parsed from `"provider/model"` strings.
 *
 * @module extensions/llm/llm-provider
 */

import type { DecisionRuntime, EmbeddingRuntime, ModelRuntime } from "#veryfront/provider/types.ts";

/** Config passed to any provider's create* method. */
export interface LLMProviderConfig {
  /** API credential — maps to OpenAI `apiKey`, Anthropic `authToken`, Google `apiKey` internally. */
  credential: string;
  /** Override the provider's base URL (e.g. Azure OpenAI, self-hosted gateway). */
  baseURL?: string;
  /** Override fetch (veryfront-cloud uses this to inject project auth headers). */
  fetch?: typeof fetch;
  /** Display name shown in errors + telemetry. Defaults to provider id. */
  name?: string;
  /**
   * Send document and image URLs on private-network or loopback hosts to the
   * provider. Off by default: the provider fetches file URLs from its own
   * network, so such a URL fails before the request is sent. Set `true` only
   * when the provider endpoint runs on the network that serves those URLs.
   */
  allowPrivateNetworkFileUrls?: boolean;
  /** Provider-specific extras. */
  [key: string]: unknown;
}

/**
 * An LLM provider implementation. Extensions register one of these with the
 * {@link LLMProviderRegistry} during setup(). `createModel` is required;
 * `createEmbedding`, `createResponses`, and `createDecisions` are optional and absent on
 * providers that don't support them.
 */
export interface LLMProvider {
  /** Stable id used in model strings: "openai" / "anthropic" / "google". */
  readonly id: string;
  createModel(modelId: string, config: LLMProviderConfig): ModelRuntime;
  createEmbedding?(modelId: string, config: LLMProviderConfig): EmbeddingRuntime;
  createResponses?(modelId: string, config: LLMProviderConfig): ModelRuntime;
  /** Typed classification and scoring; independent of text-generation support. */
  createDecisions?(modelId: string, config: LLMProviderConfig): DecisionRuntime;
}

/** Registry contract. Single impl created at bootstrap. */
export interface LLMProviderRegistry {
  register(provider: LLMProvider): void;
  unregister(id: string): void;
  get(id: string): LLMProvider | undefined;
  require(id: string): LLMProvider;
  list(): LLMProvider[];
  has(id: string): boolean;
}

/** Contract name used for `resolve()` / `provide()`. */
export const LLMProviderRegistryName = "LLMProviderRegistry" as const;
