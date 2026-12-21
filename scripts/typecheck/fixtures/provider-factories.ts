// Bound factories must retain the signatures of the installed provider methods.
import {
  type AnthropicProvider,
  createAnthropicProviderModel,
} from "@veryfront/ext-llm-anthropic";
import {
  createGoogleProviderEmbedding,
  createGoogleProviderModel,
  type GoogleProvider,
} from "@veryfront/ext-llm-google";
import {
  createOpenAIProviderDecisions,
  createOpenAIProviderEmbedding,
  createOpenAIProviderModel,
  createOpenAIProviderResponses,
  type OpenAIProvider,
} from "@veryfront/ext-llm-openai";

createAnthropicProviderModel satisfies AnthropicProvider["createModel"];
createGoogleProviderModel satisfies GoogleProvider["createModel"];
createGoogleProviderEmbedding satisfies GoogleProvider["createEmbedding"];
createOpenAIProviderModel satisfies OpenAIProvider["createModel"];
createOpenAIProviderEmbedding satisfies OpenAIProvider["createEmbedding"];
createOpenAIProviderResponses satisfies OpenAIProvider["createResponses"];
createOpenAIProviderDecisions satisfies OpenAIProvider["createDecisions"];
