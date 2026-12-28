/**
 * Workflow Discovery
 *
 * Discovers workflow definitions from user's project files.
 * Uses the same patterns as API route discovery.
 *
 * Scans:
 * - workflows/*.ts - workflow definition files
 * - workflows/**\/*.ts - nested workflow files
 *
 * Workflow files should export a workflow definition:
 * ```typescript
 * import { workflow, step } from "veryfront/workflow";
 *
 * export const myWorkflow = workflow({
 *   id: "my-workflow",
 *   steps: [step("process", { agent: "processor" })],
 * });
 *
 * // Or as default export
 * export default workflow({ ... });
 * ```
 */

import { join } from "#veryfront/compat/path";
import { logger as baseLogger } from "#veryfront/utils";
import type { RuntimeAdapter } from "#veryfront/platform";
import type { VeryfrontConfig } from "#veryfront/config";
import { collectFiles } from "#veryfront/utils/file-discovery.ts";
import { importDiscoveryModule } from "#veryfront/discovery/module-import.ts";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import type { WorkflowDefinition } from "../types.ts";
import { extractWorkflowDefinition } from "./workflow-exports.ts";
import { snapshotThrowableDiagnostic } from "#veryfront/errors/safe-diagnostics.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { normalizeProjectRelativeDiscoveryPath } from "#veryfront/utils/discovery-path-policy.ts";

const logger = baseLogger.component("workflow-discovery");
const arrayJoin = Array.prototype.join;
const arrayPush = Array.prototype.push;
const arraySlice = Array.prototype.slice;
const arraySort = Array.prototype.sort;
const MapConstructor = Map;
const mapHas = Map.prototype.has;
const mapSet = Map.prototype.set;
const objectEntries = Object.entries;
const reflectApply = Reflect.apply;

function append<T>(values: T[], value: T): void {
  reflectApply(arrayPush, values, [value]);
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function sortValues<T>(values: T[], compare: (left: T, right: T) => number): T[] {
  return reflectApply(arraySort, values, [compare]) as T[];
}

function toErrorMessage(error: unknown): string {
  return snapshotThrowableDiagnostic(error);
}

/**
 * Discovered workflow info
 */
export interface DiscoveredWorkflow {
  /** Workflow ID from the definition */
  id: string;

  /** File path where the workflow is defined */
  filePath: string;

  /** Export name (e.g., "myWorkflow" or "default") */
  exportName: string;

  /** The workflow definition */
  definition: WorkflowDefinition;
}

/** Where a workflow was found. */
export type FoundWorkflow = Omit<DiscoveredWorkflow, "definition">;

/** One export of a workflow file. `read` returns null when the export is no workflow. */
export interface WorkflowFileExport<T extends { id: string }> {
  exportName: string;
  read(): T | null;
}

/**
 * Options for workflow discovery
 */
export interface WorkflowDiscoveryOptions {
  /** Project directory */
  projectDir: string;

  /** Runtime adapter for filesystem operations */
  adapter: RuntimeAdapter;

  /** Veryfront config (for import maps, etc.) */
  config?: VeryfrontConfig;

  /** Base directory for workflows (default: "workflows") */
  workflowsDir?: string;

  /** Enable debug logging */
  debug?: boolean;

  /** Explicit host-owned capability for a trusted local or dedicated runtime. */
  allowHostProjectCodeExecution?: boolean;
}

/**
 * Result of workflow discovery
 */
export interface WorkflowDiscoveryResult<T extends FoundWorkflow = DiscoveredWorkflow> {
  /** All discovered workflows */
  workflows: T[];

  /** Errors encountered during discovery */
  errors: Array<{ filePath: string; error: string }>;
}

function finalizeWorkflowDiscoveryResult<T extends FoundWorkflow>(
  workflows: T[],
  errors: WorkflowDiscoveryResult["errors"],
): WorkflowDiscoveryResult<T> {
  const sorted = sortValues(
    reflectApply(arraySlice, workflows, []) as T[],
    (left, right) =>
      compareText(left.id, right.id) ||
      compareText(left.filePath, right.filePath) ||
      compareText(left.exportName, right.exportName),
  );
  const unique: T[] = [];

  for (let index = 0; index < sorted.length;) {
    let end = index + 1;
    while (end < sorted.length && sorted[end]!.id === sorted[index]!.id) end++;
    if (end === index + 1) {
      append(unique, sorted[index]!);
      index = end;
      continue;
    }

    const declarations: string[] = [];
    for (let declarationIndex = index; declarationIndex < end; declarationIndex++) {
      const workflow = sorted[declarationIndex]!;
      append(declarations, `${workflow.filePath} (export ${workflow.exportName})`);
    }
    const message = `Duplicate workflow id "${sorted[index]!.id}" was declared by: ${
      reflectApply(arrayJoin, declarations, [", "])
    }`;
    for (let declarationIndex = index; declarationIndex < end; declarationIndex++) {
      append(errors, {
        filePath: sorted[declarationIndex]!.filePath,
        error: message,
      });
    }
    index = end;
  }

  sortValues(
    errors,
    (left, right) =>
      compareText(left.filePath, right.filePath) || compareText(left.error, right.error),
  );
  return { workflows: unique, errors };
}

/**
 * Discover all workflows in a project
 */
export async function discoverWorkflows(
  options: WorkflowDiscoveryOptions,
): Promise<WorkflowDiscoveryResult> {
  const { projectDir, adapter, allowHostProjectCodeExecution } = options;
  return await discoverWorkflowsWith(options, async (path) => {
    const module = await importDiscoveryModule(path, {
      adapter,
      projectDir,
      allowHostProjectCodeExecution,
    });
    const found: WorkflowFileExport<{ id: string; definition: WorkflowDefinition }>[] = [];
    const exports = objectEntries(module);
    for (let index = 0; index < exports.length; index++) {
      const [exportName, value] = exports[index]!;
      append(found, {
        exportName,
        read() {
          const definition = extractWorkflowDefinition(value);
          return definition ? { id: definition.id, definition } : null;
        },
      });
    }
    return found;
  });
}

/** Read the exports of one file in the order of their names. */
function readFileExports<T extends { id: string }>(
  exports: WorkflowFileExport<T>[],
  filePath: string,
  { workflows, errors }: WorkflowDiscoveryResult<T & FoundWorkflow>,
  debug: boolean,
): void {
  sortValues(exports, (left, right) => compareText(left.exportName, right.exportName));
  for (let index = 0; index < exports.length; index++) {
    const { exportName, read } = exports[index]!;
    try {
      const workflow = read();
      if (!workflow) continue;
      append(workflows, { ...workflow, filePath, exportName });

      if (debug) {
        logger.info(
          `[WorkflowDiscovery] Found workflow "${workflow.id}" in ${filePath} (export: ${exportName})`,
        );
      }
    } catch (error) {
      append(errors, { filePath, error: toErrorMessage(error) });
    }
  }
}

/** The workflows directory as the project's filesystem names it. */
function resolveWorkflowsDir(
  projectDir: string,
  config: WorkflowDiscoveryOptions["config"],
  configuredDir: string,
): string {
  const workflowsDir = normalizeProjectRelativeDiscoveryPath(configuredDir);
  const fsType = config?.fs?.type ?? "local";
  const useRelativePaths = fsType === "github" || fsType === "veryfront-api";
  return useRelativePaths ? workflowsDir : join(projectDir, workflowsDir);
}

/** The files that may declare workflows, in the order of their paths. */
async function findWorkflowFiles(
  baseDir: string,
  adapter: WorkflowDiscoveryOptions["adapter"],
  debug: boolean,
) {
  if (!await adapter.fs.exists(baseDir)) {
    if (debug) logger.info(`No workflows directory found at ${baseDir}`);
    return [];
  }
  const files = await collectFiles({
    baseDir,
    extensions: [".ts", ".tsx", ".js", ".jsx"],
    recursive: true,
    ignorePatterns: ["node_modules", ".git", "__tests__", "*.test.*", "*.spec.*"],
    adapter,
  });
  sortValues(files, (left, right) => compareText(left.path, right.path));
  if (debug) logger.info(`Found ${files.length} potential workflow files`);
  return files;
}

/**
 * Discover the workflows of a project from files that `readFile` reads. It may evaluate them in
 * another process. A `DiscoveryUnavailableError` ends the discovery, because it says nothing about
 * the file. Any other error is listed for its file.
 */
export async function discoverWorkflowsWith<T extends { id: string }>(
  options: Omit<WorkflowDiscoveryOptions, "allowHostProjectCodeExecution">,
  readFile: (path: string) => Promise<WorkflowFileExport<T>[]>,
): Promise<WorkflowDiscoveryResult<T & FoundWorkflow>> {
  const {
    projectDir,
    adapter,
    config,
    workflowsDir: configuredWorkflowsDir = "workflows",
    debug = false,
  } = options;

  const workflows: (T & FoundWorkflow)[] = [];
  const errors: Array<{ filePath: string; error: string }> = [];

  let baseDir = configuredWorkflowsDir;

  try {
    baseDir = resolveWorkflowsDir(projectDir, config, configuredWorkflowsDir);

    if (debug) {
      logger.info(`Scanning ${baseDir} for workflows`);
    }

    const files = await findWorkflowFiles(baseDir, adapter, debug);

    // Load and extract workflows from each file
    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const file = files[fileIndex]!;
      try {
        readFileExports(await readFile(file.path), file.path, { workflows, errors }, debug);
      } catch (error) {
        if (error instanceof DiscoveryUnavailableError) throw error;
        const errorMsg = toErrorMessage(error);
        append(errors, { filePath: file.path, error: errorMsg });

        if (debug) {
          logger.warn(`Failed to load ${file.path}: ${errorMsg}`);
        }
      }
    }
  } catch (error) {
    if (error instanceof DiscoveryUnavailableError) throw error;
    const errorMsg = toErrorMessage(error);
    logger.error(`Discovery failed: ${errorMsg}`);
    append(errors, { filePath: baseDir, error: errorMsg });
  }

  const result = finalizeWorkflowDiscoveryResult(workflows, errors);
  if (debug) logger.info(`Discovered ${result.workflows.length} workflows`);
  return result;
}

/**
 * Find a specific workflow by ID
 */
export async function findWorkflowById(
  workflowId: string,
  options: WorkflowDiscoveryOptions,
): Promise<DiscoveredWorkflow | null> {
  const { workflows } = await discoverWorkflows(options);
  for (let index = 0; index < workflows.length; index++) {
    if (workflows[index]!.id === workflowId) return workflows[index]!;
  }
  return null;
}

/**
 * Create a workflow registry from discovered workflows
 */
export function createWorkflowRegistry(
  workflows: DiscoveredWorkflow[],
): Map<string, DiscoveredWorkflow> {
  const registry = new MapConstructor<string, DiscoveredWorkflow>();
  for (let index = 0; index < workflows.length; index++) {
    const workflow = workflows[index]!;
    const id = workflow.id;
    if (typeof id !== "string" || id.length === 0) {
      throw INVALID_ARGUMENT.create({
        detail: "Discovered workflow id must be a non-empty string",
      });
    }
    if (reflectApply(mapHas, registry, [id])) {
      throw INVALID_ARGUMENT.create({
        detail: `Duplicate workflow id "${id}" cannot be added to the registry`,
      });
    }
    reflectApply(mapSet, registry, [id, workflow]);
  }
  return registry;
}
