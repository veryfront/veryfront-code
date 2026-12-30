import {
  AUTO_AGENT_MODEL,
  normalizeAgentModelConfig,
  resolveConfiguredAgentModel,
} from "./model-resolution.ts";
import type { AgentConfig } from "../types.ts";

const omittedModels = new WeakMap<AgentConfig, string | undefined>();

/** Retain omitted model intent without changing the public resolved config. */
export function registerOmittedModelConfig(config: AgentConfig): void {
  omittedModels.set(config, config.model);
}

/** Restore omission when framework paths rebuild an existing agent. */
export function getAgentExecutionConfig(config: AgentConfig): AgentConfig {
  if (omittedModels.has(config) && omittedModels.get(config) === config.model) {
    return { ...config, model: undefined };
  }
  return config;
}

/**
 * Whether `requestedModel` is permitted by an agent's `allowedModels`.
 * An empty or absent list permits any model. Entries match exactly or after
 * `resolveModelId` normalization; a resolver failure does not match.
 */
export function isModelAllowed(
  allowedModels: readonly string[] | undefined,
  requestedModel: string,
  resolveModelId?: (model: string) => string,
): boolean {
  if (!allowedModels || allowedModels.length === 0) return true;
  if (allowedModels.includes(requestedModel)) return true;
  if (!resolveModelId) return false;
  const resolve = (model: string): string | undefined => {
    try {
      return resolveModelId(model);
    } catch {
      return undefined;
    }
  };
  const resolvedRequest = resolve(requestedModel);
  if (resolvedRequest === undefined) return false;
  return allowedModels.some((model) => resolve(model) === resolvedRequest);
}

// Compare explicit aliases before provider routing. "auto" is a selection
// policy and can route differently from any single configured model.
function resolveExplicitModel(model: string): string {
  const normalized = normalizeAgentModelConfig(model);
  return normalized === AUTO_AGENT_MODEL ? normalized : resolveConfiguredAgentModel(normalized);
}

/** The configured default is independent of the choices offered for an override. */
export function getModelOverrideError(
  { allowedModels }: Pick<AgentConfig, "allowedModels">,
  model: string | undefined,
): string | undefined {
  if (!model || !allowedModels || isModelAllowed(allowedModels, model, resolveExplicitModel)) {
    return;
  }
  return `Model "${model}" is not allowed. Allowed models: ${allowedModels.join(", ")}`;
}
