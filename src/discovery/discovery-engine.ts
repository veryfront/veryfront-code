import { isNormalizedAgentEntrypointPath } from "./agent-entrypoint-path.ts";
/**
 * Discovery Engine
 *
 * Core discovery orchestration that coordinates finding and registering
 * tools, agents, resources, prompts, and workflows.
 */

import { readAgentSelectorObservation } from "#veryfront/agent/factory.ts";
import type { Agent } from "#veryfront/agent/types.ts";
import { type NormalizedKnowledgeScopeSelector } from "#veryfront/knowledge/knowledge.ts";
import { detectPlatform } from "#veryfront/platform/core-platform.ts";
import { agentLogger } from "#veryfront/utils";
import { ensureError } from "#veryfront/errors";
import { createFailedModuleError } from "./failed-module.ts";
import { isExplicitHostProjectCodeExecutionAllowed } from "#veryfront/security/project-locality.ts";
import { assertProjectModulesRunHere } from "./host-evaluation.ts";
import {
  type DiscoveryConfig,
  type DiscoveryHandler,
  type DiscoveryResult,
  DiscoveryUnavailableError,
  type FileDiscoveryContext,
} from "./types.ts";
import { importAgentModule, importModule } from "./transpiler.ts";
import { findTypeScriptFiles } from "./file-discovery.ts";
import {
  agentHandler,
  evalHandler,
  promptHandler,
  resourceHandler,
  scheduleHandler,
  taskHandler,
  toolHandler,
  webhookHandler,
  workflowHandler,
} from "./handlers/index.ts";
import {
  discoverRuntimeAgentMarkdownDefinitions,
  discoverRuntimeAgentMarkdownEntrypoint,
} from "./handlers/runtime-agent-markdown-handler.ts";
import { beginAgentInventory, finishAgentInventory, recordAgentSource } from "./agent-sources.ts";
import { filenameToId, resolveDiscoveryDir } from "./discovery-utils.ts";
import { replaceProjectSkills } from "./declarative-discovery.ts";
import { recordMCPDiscoveryFailure } from "#veryfront/mcp/registry.ts";

const logger = agentLogger.component("discovery");

type SelectorObservation = Readonly<{
  agentId: string;
  exportName: string;
  path: string;
  // null means no declared selector. Explicit false normalizes to deny all.
  selector: NormalizedKnowledgeScopeSelector | null;
}>;

const observations = new WeakMap<
  DiscoveryResult,
  Map<string, { agent: Agent; observation: SelectorObservation }>
>();

/**
 * Read the exact TypeScript discovery observation before applying runtime overrides.
 * This is untrusted evidence only. A tenant can control its module and process.
 * Never grant access from this value or forward it as an authorization receipt.
 * @internal
 */
export function readDiscoveredSelector(
  result: DiscoveryResult,
  id: string,
  agent: Agent,
): SelectorObservation | undefined {
  const saved = observations.get(result)?.get(id);
  if (
    !saved || saved.agent !== agent || result.agents.get(id) !== agent ||
    (result.agentEntrypointErrors ?? result.errors).length
  ) return undefined;
  const current = readAgentSelectorObservation(agent);
  const original = saved.observation.selector;
  if (current === undefined) return undefined;
  if (current === null || original === null) {
    return current === original ? saved.observation : undefined;
  }
  const same = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length && left.every((value, index) => right[index] === value);
  return current.includeAll === original.includeAll && same(current.includes, original.includes) &&
      same(current.excludes, original.excludes)
    ? saved.observation
    : undefined;
}

/**
 * Reject stale descriptions for exact TypeScript discoveries. Markdown and
 * general discovery have no such record. This check can only refuse a read.
 * @internal
 */
export function hasDiscoverySelectorDrift(result: DiscoveryResult, id: string): boolean {
  const entries = observations.get(result);
  if (!entries) return false;
  const agent = result.agents.get(id);
  if (!agent) return entries.has(id);
  return readDiscoveredSelector(result, id, agent) === undefined;
}

function exactAgentHandler(result: DiscoveryResult, path: string): DiscoveryHandler<Agent> {
  const entries = new Map<string, { agent: Agent; observation: SelectorObservation }>();
  observations.set(result, entries);
  return {
    ...agentHandler,
    register(id, agent, file, dir, exportName) {
      const selector = readAgentSelectorObservation(agent);
      const registered = agentHandler.register(id, agent, file, dir, exportName);
      if (exportName && selector !== undefined && registered === agent) {
        entries.set(id, {
          agent,
          observation: Object.freeze({ agentId: id, exportName, path, selector }),
        });
      }
      return registered;
    },
  };
}

type DiscoveryCandidate<Candidate, Prepared> = {
  exportName: string;
  item: Candidate;
  prepared?: Prepared;
};

function isIndexModule(file: string): boolean {
  const normalized = file.replace("file://", "");
  return /(?:^|\/)index\.(?:ts|tsx|js|jsx)$/.test(normalized);
}

function compareDiscoveryFiles(a: string, b: string): number {
  const aIsIndex = isIndexModule(a);
  const bIsIndex = isIndexModule(b);
  if (aIsIndex !== bIsIndex) return aIsIndex ? 1 : -1;
  return a.localeCompare(b);
}

function collectNamedDiscoveryCandidates<T, Candidate, Prepared>(
  module: unknown,
  handler: DiscoveryHandler<T, Candidate, Prepared>,
  onError: (error: unknown) => void,
): DiscoveryCandidate<Candidate, Prepared>[] {
  const candidates: DiscoveryCandidate<Candidate, Prepared>[] = [];
  for (const [exportName, value] of Object.entries(module as Record<string, unknown>)) {
    if (exportName === "default") continue;
    try {
      if (!handler.validate(value)) continue;
      candidates.push({
        exportName,
        item: value,
        prepared: handler.prepare?.(value),
      });
    } catch (error) {
      onError(error);
    }
  }

  return candidates;
}

function getCandidateId<T, Candidate, Prepared>(
  candidate: DiscoveryCandidate<Candidate, Prepared>,
  file: string,
  dir: string,
  handler: DiscoveryHandler<T, Candidate, Prepared>,
  useExportNameFallback: boolean,
): string {
  const derivedId = handler.getId(
    candidate.item,
    file,
    dir,
    useExportNameFallback ? candidate.exportName : undefined,
  );
  if (!useExportNameFallback || handler.hasDeclaredId?.(candidate.item)) return derivedId;

  const fileId = filenameToId(file);
  if (derivedId !== fileId) return derivedId;
  return candidate.exportName;
}

/** What {@link DiscoveryConfig.loadAgentModule} loads. */
const AGENT_MODULE_TYPES = ["agent", "tool", "resource", "prompt"];

async function loadItemModule(
  file: string,
  typeName: string,
  context: FileDiscoveryContext,
): Promise<unknown> {
  if (context.loadModule) return await context.loadModule(file);
  if (AGENT_MODULE_TYPES.includes(typeName)) return await importAgentModule(file, context);
  return await importModule(file, context);
}

/**
 * Discover items of a specific type in a directory
 */
async function discoverItems<T, Candidate, Prepared>(
  dir: string,
  result: DiscoveryResult,
  context: FileDiscoveryContext,
  handler: DiscoveryHandler<T, Candidate, Prepared>,
  verbose?: boolean,
  selectedFiles?: readonly string[],
): Promise<void> {
  const files = [...(selectedFiles ?? await findTypeScriptFiles(dir, context))].sort(
    compareDiscoveryFiles,
  );
  const resultMap = handler.getResultMap(result);

  if (verbose) {
    logger.info(`Found ${files.length} ${handler.typeName} files in ${dir}`);
  }

  for (const file of files) {
    let module: unknown;
    try {
      module = await loadItemModule(file, handler.typeName, context);
    } catch (error) {
      if (error instanceof DiscoveryUnavailableError) throw error;
      result.errors.push(createFailedModuleError(file, ensureError(error), handler.typeName));

      if (verbose) {
        logger.error(`Error loading ${file}:`, error);
      }
      continue;
    }

    const recordCandidateError = (error: unknown): void => {
      result.errors.push({ file, error: ensureError(error) });
      if (verbose) {
        logger.error(`Error registering ${handler.typeName} from ${file}:`, error);
      }
    };

    const registerCandidate = (
      candidate: DiscoveryCandidate<Candidate, Prepared>,
      useExportName: boolean,
    ): void => {
      const id = getCandidateId(candidate, file, dir, handler, useExportName);
      if (
        isIndexModule(file) && !resultMap.has(id) &&
        handler.isReexport?.(id, candidate.item, resultMap)
      ) {
        if (verbose) logger.warn(`Skipping ${handler.typeName} "${id}" re-exported by ${file}`);
      } else if (resultMap.has(id)) {
        if (verbose) logger.warn(`Duplicate ${handler.typeName} "${id}" in ${file}; keeping first`);
      } else {
        const registered = handler.register(
          id,
          candidate.item,
          file,
          dir,
          candidate.exportName,
          candidate.prepared,
        );
        resultMap.set(id, registered);
        if (verbose) {
          const suffix = candidate.exportName === "default"
            ? ""
            : ` (export: ${candidate.exportName})`;
          logger.info(`Registered ${handler.typeName}: ${id}${suffix}`);
        }
      }
      if (handler.typeName === "agent") recordAgentSource(result, id, file, context.baseDir ?? "");
    };

    let defaultCandidate: DiscoveryCandidate<Candidate, Prepared> | undefined;
    try {
      const defaultItem = (module as { default?: unknown }).default;
      if (handler.validate(defaultItem)) {
        defaultCandidate = {
          exportName: "default",
          item: defaultItem,
          prepared: handler.prepare?.(defaultItem),
        };
      }
    } catch (error) {
      recordCandidateError(error);
    }

    if (defaultCandidate !== undefined) {
      try {
        registerCandidate(defaultCandidate, isIndexModule(file));
        continue;
      } catch (error) {
        recordCandidateError(error);
      }
    }

    let candidates: DiscoveryCandidate<Candidate, Prepared>[];
    try {
      candidates = collectNamedDiscoveryCandidates(module, handler, recordCandidateError);
    } catch (error) {
      recordCandidateError(error);
      continue;
    }

    if (candidates.length === 0) {
      if (verbose) {
        logger.warn(`${file} does not export a valid ${handler.typeName}`);
      }
      continue;
    }

    const useExportNameFallback = candidates.length > 1 || isIndexModule(file);
    for (const candidate of candidates) {
      try {
        registerCandidate(candidate, useExportNameFallback);
      } catch (error) {
        recordCandidateError(error);
      }
    }
  }
}

async function discoverConfiguredItems<T, Candidate, Prepared>(
  dirs: string[] | undefined,
  defaultDirs: string[],
  baseDir: string,
  result: DiscoveryResult,
  context: FileDiscoveryContext,
  handler: DiscoveryHandler<T, Candidate, Prepared>,
  verbose?: boolean,
): Promise<void> {
  for (const dir of dirs ?? defaultDirs) {
    await discoverItems(
      resolveDiscoveryDir(baseDir, dir),
      result,
      context,
      handler,
      verbose,
    );
  }
}

function createEmptyDiscoveryResult(): DiscoveryResult {
  return {
    tools: new Map(),
    agents: new Map(),
    skills: new Map(),
    resources: new Map(),
    prompts: new Map(),
    workflows: new Map(),
    tasks: new Map(),
    schedules: new Map(),
    webhooks: new Map(),
    evals: new Map(),
    errors: [],
  };
}

/**
 * Discover one kind of item from modules that `loadModule` evaluates
 * elsewhere. Files are visited and items are named as in {@link discoverAll}.
 */
export async function discoverItemsWith<T, Candidate, Prepared>(
  handler: DiscoveryHandler<T, Candidate, Prepared>,
  { baseDir, dirs, fsAdapter, loadModule }:
    & Required<Pick<FileDiscoveryContext, "baseDir" | "fsAdapter" | "loadModule">>
    & { dirs: string[] },
): Promise<DiscoveryResult["errors"]> {
  const result = createEmptyDiscoveryResult();
  const context: FileDiscoveryContext = {
    platform: detectPlatform(),
    baseDir,
    fsAdapter,
    loadModule,
    onReadError: (file, error) => result.errors.push({ file, error: ensureError(error) }),
  };
  await discoverConfiguredItems(dirs, dirs, baseDir, result, context, handler);
  return result.errors;
}

/**
 * Discover all items in configured directories
 */
export async function discoverAll(config: DiscoveryConfig): Promise<DiscoveryResult> {
  if (!config.loadAgentModule) assertProjectModulesRunHere("Discovery without a module loader");
  const hostExecutionAllowed = isExplicitHostProjectCodeExecutionAllowed(config);
  if (!hostExecutionAllowed && !config.loadAgentModule) {
    throw new TypeError(
      "Executable project discovery requires explicit trusted-local execution",
    );
  }

  if (config.agentEntrypoint && !isNormalizedAgentEntrypointPath(config.agentEntrypoint.path)) {
    throw new TypeError("Expected a normalized agent source file");
  }
  const baseDir = config.baseDir;

  const context: FileDiscoveryContext = {
    platform: detectPlatform(),
    fsAdapter: config.fsAdapter,
    cacheNamespace: config.cacheNamespace,
    baseDir,
    ...(hostExecutionAllowed ? { allowHostProjectCodeExecution: true } : {}),
    // Whoever loads modules elsewhere must learn that some were not found because
    // the source could not be read.
    ...(config.loadAgentModule
      ? { loadAgentModule: config.loadAgentModule, abortOnReadError: true }
      : {}),
    assertCurrent: config.assertCurrent,
  };

  const result = createEmptyDiscoveryResult();

  // Discover tools
  await discoverConfiguredItems(
    config.toolDirs,
    ["tools"],
    baseDir,
    result,
    context,
    toolHandler,
    config.verbose,
  );

  // Global skills are discovered BEFORE agents so that directory-agent
  // colocated skills (registered during agent discovery) survive the clear and
  // owned-short-name shadow diagnostics can see the global ids they shadow.
  await replaceProjectSkills(config, result, context);

  // Discover agents. Keep this phase separate from unrelated global primitive diagnostics.
  const agentErrorStart = result.errors.length;
  context.onReadError = (file, error) => {
    result.errors.push({
      file,
      error: error instanceof Error ? error : new Error("Directory scan failed"),
    });
  };
  if (config.agentEntrypoint) {
    const file = resolveDiscoveryDir(baseDir, config.agentEntrypoint.path);
    const dir = file.slice(0, file.lastIndexOf("/"));
    if (/\.tsx?$/.test(file)) {
      await discoverItems(
        dir,
        result,
        context,
        exactAgentHandler(result, config.agentEntrypoint.path),
        config.verbose,
        [`file://${file}`],
      );
    } else if (file.endsWith(".md")) {
      await discoverRuntimeAgentMarkdownEntrypoint(
        file,
        result,
        context,
        config.agentEntrypoint.path,
      );
    } else {
      result.errors.push({ file, error: new TypeError("Unsupported agent source file") });
    }
  } else {
    beginAgentInventory(result);
    for (const dir of config.agentDirs ?? ["agents"]) {
      const agentDir = resolveDiscoveryDir(baseDir, dir);
      await discoverItems(agentDir, result, context, agentHandler, config.verbose);
      await discoverRuntimeAgentMarkdownDefinitions(agentDir, result, context);
    }
  }

  context.onReadError = undefined;
  finishAgentInventory(result, result.errors.length === agentErrorStart);
  if (config.agentEntrypoint) result.agentEntrypointErrors = result.errors.slice(agentErrorStart);

  // Discover resources
  const mcpErrorStart = result.errors.length;
  await discoverConfiguredItems(
    config.resourceDirs,
    ["resources"],
    baseDir,
    result,
    context,
    resourceHandler,
    config.verbose,
  );

  if (config.loadAgentModule) {
    recordMCPDiscoveryFailure(result, "resource", result.errors[mcpErrorStart]?.error);
  }

  // Discover prompts
  const promptErrorStart = result.errors.length;
  await discoverConfiguredItems(
    config.promptDirs,
    ["prompts"],
    baseDir,
    result,
    context,
    promptHandler,
    config.verbose,
  );

  if (config.loadAgentModule) {
    recordMCPDiscoveryFailure(result, "prompt", result.errors[promptErrorStart]?.error);
  }

  // Discover workflows
  await discoverConfiguredItems(
    config.workflowDirs,
    ["workflows"],
    baseDir,
    result,
    context,
    workflowHandler,
    config.verbose,
  );

  // Discover tasks
  await discoverConfiguredItems(
    config.taskDirs,
    ["tasks"],
    baseDir,
    result,
    context,
    taskHandler,
    config.verbose,
  );

  // Discover schedules
  await discoverConfiguredItems(
    config.scheduleDirs,
    ["schedules"],
    baseDir,
    result,
    context,
    scheduleHandler,
    config.verbose,
  );

  // Discover webhooks
  await discoverConfiguredItems(
    config.webhookDirs,
    ["webhooks"],
    baseDir,
    result,
    context,
    webhookHandler,
    config.verbose,
  );

  // Discover eval definitions
  await discoverConfiguredItems(
    config.evalDirs,
    ["evals"],
    baseDir,
    result,
    context,
    evalHandler,
    config.verbose,
  );

  return result;
}
