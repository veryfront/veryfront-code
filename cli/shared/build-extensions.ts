/**
 * Extension composition for `veryfront build`.
 *
 * Compose project extensions before resolving build contracts, including CSS
 * processors. This honors the configured processor even when no server starts.
 *
 * @module cli/shared/build-extensions
 */

import { orchestrateExtensions } from "veryfront/extensions";
import {
  createEvalReportExporterRegistry,
  EvalReportExporterRegistryName,
} from "veryfront/extensions/eval";
import { createLLMProviderRegistry, LLMProviderRegistryName } from "veryfront/extensions/llm";
import { cliLogger } from "#cli/utils";
import { createBuiltinExtensions } from "../../src/extensions/builtin-extensions.ts";

type OrchestrateExtensions = typeof orchestrateExtensions;
type OrchestrateOptions = Parameters<OrchestrateExtensions>[0];

/**
 * Compose the extensions a production build needs.
 *
 * `orchestrate` is a test seam and defaults to the real implementation.
 */
export async function setupBuildCliExtensions(
  projectDir: string,
  config: OrchestrateOptions["config"],
  orchestrate: OrchestrateExtensions = orchestrateExtensions,
): Promise<Awaited<ReturnType<OrchestrateExtensions>>> {
  return await orchestrate({
    projectDir,
    config,
    logger: cliLogger.component("build-extensions"),
    primeContracts: {
      [LLMProviderRegistryName]: createLLMProviderRegistry(),
      [EvalReportExporterRegistryName]: createEvalReportExporterRegistry(),
    },
    builtinExtensions: createBuiltinExtensions(),
  });
}
