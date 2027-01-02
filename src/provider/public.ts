/**
 * Register model providers and resolve model IDs to runtimes.
 *
 * @module provider
 *
 * @example Resolve a model
 * ```ts
 * import { resolveModel } from "veryfront/provider";
 *
 * const model = resolveModel("veryfront-cloud/openai/gpt-5.4-mini");
 * ```
 */
export {
  clearModelProviders,
  getRegisteredModelProviders,
  hasModelProvider,
  type ModelProviderFactory,
  type ModelProviderRegistrationDisposer,
  type ModelRuntime,
  registerModelProvider,
  resolveModel,
} from "./index.ts";
