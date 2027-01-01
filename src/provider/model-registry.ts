/**
 * Model Registry - Provider Adapter Layer
 *
 * Maps "provider/model" strings to framework-compatible model runtimes.
 * The current implementation delegates to provider adapters while maintaining
 * control over the public API surface.
 *
 * Project-scoped: each project gets its own provider namespace.
 * Auto-initialized providers from env vars are shared across all projects
 * but resolve credentials lazily per-request via AsyncLocalStorage so each
 * project uses its own API keys.
 *
 * @module
 */

import "#veryfront/agent/runtime/agent-code-required.ts";
import { createError, toError } from "#veryfront/errors";
import {
  getAnthropicEnvConfig,
  getGoogleGenAICredentialEnvName,
  getGoogleGenAIEnvConfig,
  getMistralEnvConfig,
  getOpenAIEnvConfig,
} from "#veryfront/config/env.ts";
import { ensureBuiltinLLMProviders } from "#veryfront/extensions/builtin-extensions.ts";
import { ProjectScopedRegistryManager } from "#veryfront/registry/project-scoped-registry-manager.ts";
import { tryGetRegistryScopeId } from "#veryfront/cache/cache-key-builder.ts";
import { DEFAULT_GOOGLE_BASE_URL } from "#veryfront/provider/runtime-loader/provider-endpoints.ts";
import { isOpenAIBaseURL } from "#veryfront/provider/runtime-loader/inline-file.ts";
import { createOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { requireProviderCredential } from "./runtime-loader/provider-request-init.ts";
import { createLocalModel } from "./local/model-runtime-adapter.ts";
import { createVeryfrontCloudModel } from "./veryfront-cloud/provider.ts";
import type { ModelRuntime } from "./types.ts";

/** Public API contract for model provider factory. */
export type ModelProviderFactory = (modelId: string) => ModelRuntime;
export type ModelProviderRegistrationDisposer = () => void;

const manager = new ProjectScopedRegistryManager<ModelProviderFactory>(
  "model-provider",
);
const bootstrapProviders = new Map<string, ModelProviderFactory>();

/**
 * A built-in provider factory. Without `credential` it reads the provider key
 * from the environment; with one it uses that key for the runtime it returns
 * and reads only the base URL from the environment.
 */
type CredentialModelProviderFactory = (modelId: string, credential?: string) => ModelRuntime;
const credentialProviders = new Map<string, CredentialModelProviderFactory>();

function registerCredentialProvider(name: string, factory: CredentialModelProviderFactory): void {
  credentialProviders.set(name, factory);
  manager.registerShared(name, (id) => factory(id));
}
let autoInitialized = false;

function normalizeProviderName(name: string): string {
  if (typeof name !== "string") {
    throw new TypeError("Model provider name must be a non-empty string without slashes");
  }

  const normalizedName = name.trim();
  if (!normalizedName || normalizedName.includes("/")) {
    throw new TypeError("Model provider name must be a non-empty string without slashes");
  }
  return normalizedName;
}

function requireModelRuntime(value: unknown, modelString: string): ModelRuntime {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    throw new TypeError(
      `Model provider for "${modelString}" returned an invalid runtime: expected an object`,
    );
  }

  let doGenerate: unknown;
  let doStream: unknown;
  try {
    doGenerate = Reflect.get(value, "doGenerate");
    doStream = Reflect.get(value, "doStream");
  } catch (cause) {
    throw new TypeError(
      `Model provider for "${modelString}" returned an unreadable runtime`,
      { cause },
    );
  }

  if (typeof doGenerate !== "function" || typeof doStream !== "function") {
    throw new TypeError(
      `Model provider for "${modelString}" returned an invalid runtime: ` +
        "doGenerate and doStream must be functions",
    );
  }

  return value as ModelRuntime;
}

function getOpenAIEnvProviderName(baseURL: string | undefined): "openai" | "openai-compatible" {
  return isOpenAIBaseURL(baseURL) ? "openai" : "openai-compatible";
}

/**
 * Register a custom model provider factory for the active project scope or
 * application bootstrap.
 *
 * Registration inside a project source context is isolated to that context.
 * Registration during application bootstrap, outside a project context, is a
 * default visible to every project unless the project registers an override.
 *
 * @example
 * ```ts
 * const unregister = registerModelProvider(
 *   "custom",
 *   (id) => createCustomRuntime(id),
 * );
 *
 * // Call during teardown when the registration is no longer needed.
 * unregister();
 * ```
 */
export function registerModelProvider(
  name: string,
  factory: ModelProviderFactory,
): ModelProviderRegistrationDisposer {
  const normalizedName = normalizeProviderName(name);
  if (typeof factory !== "function") {
    throw new TypeError("Model provider factory must be a function");
  }

  const ownedFactory: ModelProviderFactory = (modelId) => factory(modelId);
  if (tryGetRegistryScopeId() !== null) {
    return manager.registerOwned(normalizedName, ownedFactory);
  }

  bootstrapProviders.set(normalizedName, ownedFactory);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (bootstrapProviders.get(normalizedName) === ownedFactory) {
      bootstrapProviders.delete(normalizedName);
    }
  };
}

/**
 * Auto-initialize model providers from environment variables.
 *
 * Factories are registered as shared (available to all projects) but read
 * env vars lazily at call time via getEnv() / AsyncLocalStorage so each
 * request resolves the **current project's** API key — not whichever key
 * happened to be active when the factory was first created.
 *
 * Called once; subsequent calls are no-ops.
 */
function autoInitializeFromEnv(): void {
  if (autoInitialized) return;
  autoInitialized = true;

  /**
   * Names of the built-in provider credentials that are currently configured.
   *
   * Names only, never values: this string is embedded in an error message that
   * gets logged, so it must never be able to leak a key.
   */
  function configuredProviderCredentials(): string[] {
    const configured: string[] = [];
    if (getOpenAIEnvConfig().apiKey) configured.push("OPENAI_API_KEY");
    if (getAnthropicEnvConfig().apiKey) configured.push("ANTHROPIC_API_KEY");
    const googleCredential = getGoogleGenAICredentialEnvName();
    if (googleCredential) configured.push(googleCredential);
    if (getMistralEnvConfig().apiKey) configured.push("MISTRAL_API_KEY");
    return configured;
  }

  /**
   * Message for a model whose provider has no credential configured.
   *
   * Names the model that could not be served and what *is* configured, so the
   * reader does not have to guess which of several providers the failure came
   * from. Only credential names appear, never values.
   */
  function missingCredentialMessage(
    envVar: string,
    provider: string,
    modelId: string,
  ): string {
    const configured = configuredProviderCredentials();
    const available = configured.length > 0
      ? `Configured provider credentials: ${configured.join(", ")}.`
      : "No built-in provider credentials are configured.";

    return `${envVar} is not set, so model "${provider}/${modelId}" cannot be served. ` +
      `${available} ` +
      `Set ${envVar}, choose a model from a configured provider, ` +
      `or register a custom provider with registerModelProvider().`;
  }

  // Register lazy factories that resolve credentials per-request.
  // createOpenAI/createAnthropic/createGoogleGenerativeAI are lightweight
  // constructors (no network calls), so instantiating per-resolution is fine.

  registerCredentialProvider("openai", (id, credential) => {
    const config = getOpenAIEnvConfig();
    const apiKey = credential ?? config.apiKey;
    if (!apiKey) {
      throw toError(
        createError({
          type: "config",
          message: missingCredentialMessage("OPENAI_API_KEY", "openai", id),
        }),
      );
    }
    const registry = ensureBuiltinLLMProviders();
    const provider = registry.get("openai");
    if (provider) {
      return provider.createModel(id, {
        credential: apiKey,
        baseURL: config.baseURL,
        fetch: createOriginBoundOutboundFetch(
          config.baseURL ?? "https://api.openai.com/v1",
        ),
        providerName: getOpenAIEnvProviderName(config.baseURL),
      });
    }
    throw toError(createError({
      type: "config",
      message:
        "OpenAI provider not installed. Add @veryfront/ext-llm-openai to use openai/* models.",
    }));
  });

  registerCredentialProvider("anthropic", (id, credential) => {
    const config = getAnthropicEnvConfig();
    const apiKey = credential ?? config.apiKey;
    if (!apiKey) {
      throw toError(
        createError({
          type: "config",
          message: missingCredentialMessage("ANTHROPIC_API_KEY", "anthropic", id),
        }),
      );
    }
    const registry = ensureBuiltinLLMProviders();
    const provider = registry.get("anthropic");
    if (provider) {
      return provider.createModel(id, {
        credential: apiKey,
        baseURL: config.baseURL,
        fetch: createOriginBoundOutboundFetch(
          config.baseURL ?? "https://api.anthropic.com/v1",
        ),
      });
    }
    throw toError(createError({
      type: "config",
      message:
        "Anthropic provider not installed. Add @veryfront/ext-llm-anthropic to use anthropic/* models.",
    }));
  });

  registerCredentialProvider("google", (id, credential) => {
    const config = getGoogleGenAIEnvConfig();
    const apiKey = credential ?? config.apiKey;
    if (!apiKey) {
      throw toError(
        createError({
          type: "config",
          message: missingCredentialMessage(
            "GOOGLE_API_KEY (or GOOGLE_GENERATIVE_AI_API_KEY)",
            "google",
            id,
          ),
        }),
      );
    }
    const registry = ensureBuiltinLLMProviders();
    const provider = registry.get("google");
    if (provider) {
      return provider.createModel(id, {
        credential: apiKey,
        baseURL: config.baseURL,
        // The outbound fetch is origin-bound, so it has to track the same base
        // URL the request builders use. Pinning it to the default would reject
        // every request to a custom endpoint.
        fetch: createOriginBoundOutboundFetch(config.baseURL ?? DEFAULT_GOOGLE_BASE_URL),
      });
    }
    throw toError(
      createError({
        type: "config",
        message:
          "Google provider not installed. Add @veryfront/ext-llm-google to use google/* models.",
      }),
    );
  });

  registerCredentialProvider("mistral", (id, credential) => {
    const config = getMistralEnvConfig();
    const apiKey = credential ?? config.apiKey;
    if (!apiKey) {
      throw toError(
        createError({
          type: "config",
          message: missingCredentialMessage("MISTRAL_API_KEY", "mistral", id),
        }),
      );
    }
    const registry = ensureBuiltinLLMProviders();
    const provider = registry.get("openai");
    if (provider) {
      return provider.createModel(id, {
        credential: apiKey,
        baseURL: config.baseURL,
        fetch: createOriginBoundOutboundFetch(
          config.baseURL ?? "https://api.mistral.ai/v1",
        ),
        name: "mistral",
        providerName: "mistral",
      });
    }
    throw toError(createError({
      type: "config",
      message:
        "OpenAI-compatible provider not installed. Add @veryfront/ext-llm-openai to use mistral/* models " +
        "(Mistral uses the OpenAI-compatible wire format and is routed through the openai extension).",
    }));
  });

  // The local provider is always available and needs no API key.
  // createLocalModel is a lightweight synchronous constructor — the actual
  // @huggingface/transformers import and model loading happen lazily on the
  // first prepare/doGenerate/doStream call, so this adds no startup overhead.
  manager.registerShared("local", (id) => {
    return createLocalModel(id);
  });

  manager.registerShared("veryfront-cloud", (id) => {
    return createVeryfrontCloudModel(id);
  });
}

/**
 * Resolve a "provider/model" string to a framework-compatible model runtime.
 *
 * Auto-initializes providers from environment on first call.
 *
 * @example
 * ```ts
 * const model = resolveModel("openai/gpt-4o");
 * ```
 */
export function resolveModel(modelString: string): ModelRuntime {
  return resolveModelWithApplicationFactoryRunner(modelString, (fn) => fn());
}

/** @internal Resolve a model with a scoped runner for application provider factories. */
export function resolveModelWithApplicationFactoryRunner(
  modelString: string,
  runApplicationFactory: (fn: () => ModelRuntime) => ModelRuntime,
): ModelRuntime {
  const { providerName, modelId } = parseModelString(modelString);

  autoInitializeFromEnv();
  const applicationFactory = manager.getOwn(providerName) ?? bootstrapProviders.get(providerName);
  const factory = applicationFactory ?? manager.get(providerName);
  if (!factory) {
    const available = getRegisteredModelProviders().join(", ") || "none";
    throw toError(
      createError({
        type: "agent",
        message:
          `Model provider "${providerName}" not registered. Register it during application ` +
          `composition with registerModelProvider() before resolving models. Available: ${available}`,
      }),
    );
  }

  const model = applicationFactory
    ? runApplicationFactory(() => applicationFactory(modelId))
    : factory(modelId);
  return requireModelRuntime(model, modelString);
}

/**
 * @internal Resolve a built-in provider model that presents `credential`
 * instead of the provider key from the environment.
 *
 * Only the built-in key-based providers take a credential. A provider the
 * application registered itself, and a provider that takes no key, fail here
 * instead of silently calling with a different identity. Messages name the
 * model, never the credential.
 */
export function resolveModelWithCredential(modelString: string, credential: unknown): ModelRuntime {
  const { providerName, modelId } = parseModelString(modelString);

  let validated: string;
  try {
    validated = requireProviderCredential(credential, "Model transport credential");
  } catch (error) {
    throw toError(
      createError({
        type: "config",
        message: error instanceof Error ? error.message : "Model transport credential is invalid",
      }),
    );
  }

  autoInitializeFromEnv();
  const factory = hasApplicationModelProvider(providerName)
    ? undefined
    : credentialProviders.get(providerName);
  if (!factory) {
    const supported = Array.from(credentialProviders.keys()).join(", ");
    throw toError(
      createError({
        type: "config",
        message: `Model "${modelString}" cannot take a credential from resolveModelTransport. ` +
          `Only the built-in providers (${supported}) accept one, and only when the ` +
          `application has not registered its own runtime for that provider. ` +
          `Return a model runtime from the hook instead.`,
      }),
    );
  }

  return requireModelRuntime(factory(modelId, validated), modelString);
}

function parseModelString(modelString: string): { providerName: string; modelId: string } {
  if (typeof modelString !== "string") {
    throw new TypeError('Model must be a string in "provider/model" format');
  }

  const slashIndex = modelString.indexOf("/");
  if (slashIndex === -1) {
    throw toError(
      createError({
        type: "config",
        message:
          `Invalid model string: "${modelString}". Expected "provider/model" (e.g. "openai/gpt-4o").`,
      }),
    );
  }

  const providerName = modelString.slice(0, slashIndex);
  const modelId = modelString.slice(slashIndex + 1);

  if (
    !providerName ||
    !modelId ||
    providerName !== providerName.trim() ||
    modelId !== modelId.trim()
  ) {
    throw toError(
      createError({
        type: "config",
        message:
          `Invalid model string: "${modelString}". Both provider and model name are required.`,
      }),
    );
  }

  return { providerName, modelId };
}

/**
 * Check whether a model provider is available in the current scope.
 *
 * Project overrides, application bootstrap defaults, and framework-provided
 * shared providers are all considered.
 */
export function hasModelProvider(name: string): boolean {
  const normalizedName = normalizeProviderName(name);
  autoInitializeFromEnv();
  return manager.getOwn(normalizedName) !== undefined ||
    bootstrapProviders.has(normalizedName) ||
    manager.has(normalizedName);
}

/**
 * @internal Whether the application registered its own runtime for a provider
 * with {@link registerModelProvider}, in the active project scope or at
 * application bootstrap. The built-in providers registered from the
 * environment do not count, so this is how model resolution tells an
 * application's own `openai` runtime from the built-in one.
 */
export function hasApplicationModelProvider(name: string): boolean {
  const normalizedName = normalizeProviderName(name);
  return manager.getOwn(normalizedName) !== undefined || bootstrapProviders.has(normalizedName);
}

/**
 * Get provider names available in the current scope.
 *
 * The result includes project overrides, application bootstrap defaults, and
 * framework-provided shared providers without duplicates.
 */
export function getRegisteredModelProviders(): string[] {
  autoInitializeFromEnv();
  return Array.from(new Set([...manager.getAllIds(), ...bootstrapProviders.keys()]));
}

/**
 * Eagerly verify that the resolved model's runtime is available.
 *
 * Provider runtimes can expose an idempotent `prepare()` hook to perform work
 * that must fail before an HTTP response stream is created. Runtimes without a
 * preparation phase require no action.
 */
export async function ensureModelReady(
  model: ModelRuntime,
  abortSignal?: AbortSignal,
): Promise<void> {
  const prepare = model.prepare;
  if (prepare === undefined) return;
  if (typeof prepare !== "function") {
    throw new TypeError("Model runtime prepare hook must be a function");
  }
  await prepare.call(model, abortSignal);
}

/** Clear all registered model providers and reset lazy built-ins (for testing). */
export function clearModelProviders(): void {
  manager.clearAll();
  bootstrapProviders.clear();
  credentialProviders.clear();
  autoInitialized = false;
}
