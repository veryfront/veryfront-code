import { createError, toError } from "#veryfront/errors";
import { createGoogleProviderEmbedding } from "@veryfront/ext-llm-google";
import {
  getHostEnvExcludingEnvFile,
  getHostSecret,
} from "#veryfront/platform/compat/process/env.ts";
import type { EmbeddingRuntime } from "#veryfront/provider/types.ts";
import { tryResolve } from "#veryfront/extensions/contracts.ts";
import type { LLMProviderRegistry } from "#veryfront/extensions/llm/index.ts";
import { LLMProviderRegistryName } from "#veryfront/extensions/llm/index.ts";
import {
  createVeryfrontCloudFetch,
  parseVeryfrontCloudModelId,
  requireVeryfrontCloudBootstrap,
  resolveVeryfrontCloudGatewayRoute,
} from "#veryfront/provider/veryfront-cloud/shared.ts";
import { createVeryfrontCloudOpenAIEmbeddingModel } from "#veryfront/provider/veryfront-cloud/openai.ts";
import { createVeryfrontCloudEmbeddingCaptureFetch } from "#veryfront/provider/veryfront-cloud/embedding-capture.ts";

const randomUUID = crypto.randomUUID.bind(crypto);

/** Host flag that turns on durable capture of managed embedding sends. */
export const EMBEDDING_CALL_CAPTURE_ENV = "VERYFRONT_EMBEDDING_CALL_CAPTURE";

/**
 * Capture posts each managed embedding send to the run's embedding-context
 * endpoint before dispatch. It stays off unless the host sets the flag to "1",
 * so runs keep embedding against platforms that do not accept captures yet.
 * A project env file cannot turn it on.
 */
export function isEmbeddingCallCaptureEnabled(
  readHostEnv: (key: string) => string | undefined = getHostEnvExcludingEnvFile,
): boolean {
  return readHostEnv(EMBEDDING_CALL_CAPTURE_ENV) === "1";
}

export function createVeryfrontCloudEmbeddingModel(modelId: string): EmbeddingRuntime {
  return createCloudEmbeddingModel(modelId);
}

/** @internal Build an embedding transport with private signed inference authority. */
export function createVeryfrontCloudInferenceEmbeddingModel(
  modelId: string,
  inferenceCredential: string | (() => string),
  options: {
    apiBaseUrl: string;
    assertInferenceCredentialActive: () => void;
    /** Capture each send even when the host flag is off; for callers that bind their own capture writer. */
    captureModelCalls?: boolean;
  },
): EmbeddingRuntime {
  return createCloudEmbeddingModel(modelId, inferenceCredential, options);
}

function createCloudEmbeddingModel(
  modelId: string,
  inferenceCredential?: string | (() => string),
  options?: {
    apiBaseUrl: string;
    assertInferenceCredentialActive: () => void;
    captureModelCalls?: boolean;
  },
): EmbeddingRuntime {
  options?.assertInferenceCredentialActive();
  const { provider, modelId: upstreamModelId } = parseVeryfrontCloudModelId(modelId, "embedding");
  const { apiBaseUrl, apiToken, projectSlug } = requireVeryfrontCloudBootstrap(
    typeof inferenceCredential === "function" ? inferenceCredential() : inferenceCredential,
    options?.apiBaseUrl,
  );
  const { baseURL, neutral, wireModelProvider } = resolveVeryfrontCloudGatewayRoute(
    apiBaseUrl,
    provider,
  );
  const cloudFetch = createVeryfrontCloudFetch(
    apiToken,
    baseURL,
    projectSlug,
    {
      ...(neutral
        ? { neutralRoute: true, ...(wireModelProvider ? { wireModelProvider } : {}) }
        : {}),
      inferenceCredential: inferenceCredential !== undefined,
      ...(typeof inferenceCredential === "function"
        ? { getInferenceCredential: inferenceCredential }
        : {}),
      ...(options
        ? { assertInferenceCredentialActive: options.assertInferenceCredentialActive }
        : {}),
    },
  );
  const fetch = provider === "google" || provider === "openai"
    ? createVeryfrontCloudEmbeddingCaptureFetch({
      provider: provider === "google" ? "google" : "openai",
      model: upstreamModelId,
      baseURL,
      captureRequired: inferenceCredential !== undefined,
      capture: options?.captureModelCalls ?? isEmbeddingCallCaptureEnabled(),
      ...(options
        ? { assertInferenceCredentialActive: options.assertInferenceCredentialActive }
        : {}),
      transport: cloudFetch,
    })
    : cloudFetch;
  const usesHostPrivateCredential = getHostSecret("VERYFRONT_API_TOKEN") === apiToken;
  const usesPrivateCredential = inferenceCredential !== undefined || usesHostPrivateCredential;
  const providerCredential = usesPrivateCredential ? `vf-placeholder-${randomUUID()}` : apiToken;

  switch (provider) {
    case "openai":
      return createVeryfrontCloudOpenAIEmbeddingModel(upstreamModelId, {
        apiToken: providerCredential,
        baseURL,
        fetch,
      });

    case "google": {
      if (usesPrivateCredential) {
        return createGoogleProviderEmbedding(upstreamModelId, {
          credential: providerCredential,
          baseURL,
          name: "veryfront-cloud",
          fetch,
        });
      }
      const registry = tryResolve<LLMProviderRegistry>(LLMProviderRegistryName);
      const google = registry?.get("google");
      if (google?.createEmbedding) {
        return google.createEmbedding(upstreamModelId, {
          credential: providerCredential,
          baseURL,
          name: "veryfront-cloud",
          fetch,
        });
      }
      // Scoped Cloud callers need the built-in transport before a project initializes extensions.
      return createGoogleProviderEmbedding(upstreamModelId, {
        credential: providerCredential,
        baseURL,
        name: "veryfront-cloud",
        fetch,
      });
    }
  }

  throw toError(
    createError({
      type: "config",
      message: `Embedding provider "${provider}" is not supported for veryfront-cloud.`,
    }),
  );
}
