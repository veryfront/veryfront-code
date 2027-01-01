import { INITIALIZATION_ERROR } from "#veryfront/errors";
import type { DiscoveryResult } from "#veryfront/discovery";
import { discoverProjectSkills } from "#veryfront/discovery/declarative-discovery.ts";
import { serverLogger } from "#veryfront/utils";
import { LRUCacheAdapter } from "#veryfront/utils/cache/stores/memory/lru-cache-adapter.ts";
import { clearTrackedAgents, createProjectDiscoveryConfig } from "#veryfront/discovery";
import { tryGetRegistryScopeContext } from "#veryfront/cache/cache-key-builder.ts";
import {
  registerRegistryScopeEvictionListener,
  runWithRegistryTransaction,
} from "#veryfront/registry/project-scoped-registry-manager.ts";
import { sanitizeUrlCredentials } from "#veryfront/utils/logger/redact.ts";
import { HOST_PROJECT_EXECUTION_OVERRIDE_ENV } from "#veryfront/security/host-execution-policy.ts";
import { requiresIsolatedProjectRuntime } from "#veryfront/security/project-locality.ts";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import { ProjectBuildLimitError } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import {
  evictWorkerScopeIfPresent,
  isAgentIsolationEnabled,
  requiresImmediateWorkerAdmission,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import type { HandlerContext } from "../../types.ts";

const logger = serverLogger.component("api-wrapper");

/**
 * Tracks in-flight and completed primitive discovery per project+release.
 *
 * Key: `{projectSlug}:{releaseId}` for production, `{projectSlug}:preview` for preview.
 * This ensures a new deployment triggers re-discovery of agents/tools.
 *
 * Using a Map<string, Promise> deduplicates concurrent requests and
 * allows retry on failure (the key is deleted if discovery rejects).
 */
interface DiscoveryRecord {
  /** One source registry owns one active selection; switching selection must rebuild it. */
  entrypointPath?: string;
  promise: Promise<DiscoveryResult>;
  immediateAdmission: boolean;
  completed?: boolean;
  sourceSnapshotVersion?: number;
  sourceFingerprint?: string;
  /**
   * Set only when this record's owner removed its own record from the cache:
   * after a mutable partial result, or after its own hard failure. An eviction
   * or a replacement never sets it.
   */
  discardedAfterCompletion?: boolean;
  /** Set when the result has errors: rediscover once the clock reaches it. */
  retryAt?: number;
  /** A module could not be described, here or in the results this one replaced. */
  undescribed?: boolean;
}

const discoveredProjects = new LRUCacheAdapter({ maxEntries: 1000 });

/**
 * How long a production release keeps a discovery result that has per-file
 * errors. A release cannot change, so the errors are either a defect in the
 * release, which must not cost a full rediscovery on every run and resume,
 * or a transient read failure, which the next
 * discovery after this window retries.
 */
export const PRODUCTION_DISCOVERY_ERROR_RETRY_MS = 60_000;

/**
 * The same for the first try with a module that its worker could not describe,
 * which often passes at once. A module that fails again gets the longer window.
 */
export const UNDESCRIBED_MODULE_RETRY_MS = 5_000;

let now: () => number = Date.now;

/** Replace the clock that times discovery retries; `undefined` restores it. */
export function __setProjectDiscoveryClockForTests(clock: (() => number) | undefined): void {
  now = clock ?? Date.now;
}
const MAX_DISCOVERY_FAILURES_TO_LOG = 5;
const MAX_DISCOVERY_ERROR_MESSAGE_LENGTH = 500;

const DISCOVERY_SOURCE_KINDS: Readonly<Record<string, string>> = {
  agents: "agent",
  evals: "eval",
  prompts: "prompt",
  resources: "resource",
  schedules: "schedule",
  skills: "skill",
  tasks: "task",
  tools: "tool",
  webhooks: "webhook",
  workflows: "workflow",
};

function withoutFileProtocol(path: string): string {
  return path.replace(/^file:\/\//, "").replaceAll("\\", "/");
}

function projectRelativeDiscoveryFile(file: string, projectDir: string): string {
  const normalizedFile = withoutFileProtocol(file);
  const normalizedProjectDir = withoutFileProtocol(projectDir).replace(/\/$/, "");

  if (normalizedProjectDir && normalizedFile.startsWith(`${normalizedProjectDir}/`)) {
    return normalizedFile.slice(normalizedProjectDir.length + 1);
  }
  if (!normalizedFile.startsWith("/") && !/^[A-Za-z]:\//.test(normalizedFile)) {
    return normalizedFile.replace(/^\.\//, "");
  }

  const segments = normalizedFile.split("/").filter(Boolean);
  return segments.slice(-2).join("/") || "unknown";
}

function sanitizeDiscoveryErrorMessage(
  message: string,
  file: string,
  projectDir: string,
  relativeFile: string,
): string {
  let sanitized = sanitizeUrlCredentials(message);
  const normalizedFile = withoutFileProtocol(file);
  const normalizedProjectDir = withoutFileProtocol(projectDir).replace(/\/$/, "");

  for (const path of [file, normalizedFile]) {
    if (path) sanitized = sanitized.replaceAll(path, relativeFile);
  }
  if (normalizedProjectDir) {
    sanitized = sanitized.replaceAll(normalizedProjectDir, "<project>");
  }

  return sanitized.length <= MAX_DISCOVERY_ERROR_MESSAGE_LENGTH
    ? sanitized
    : `${sanitized.slice(0, MAX_DISCOVERY_ERROR_MESSAGE_LENGTH - 3)}...`;
}

/** What the logs say about files that could not be discovered. */
export function summarizeDiscoveryFailures(
  errors: DiscoveryResult["errors"],
  projectDir: string,
): Array<{ file: string; sourceKind: string; message: string }> {
  return errors.slice(0, MAX_DISCOVERY_FAILURES_TO_LOG).map(({ file, error }) => {
    const relativeFile = projectRelativeDiscoveryFile(file, projectDir);
    const topLevelDir = relativeFile.split("/", 1)[0] ?? "";
    return {
      file: relativeFile,
      sourceKind: DISCOVERY_SOURCE_KINDS[topLevelDir] ?? "unknown",
      message: sanitizeDiscoveryErrorMessage(error.message, file, projectDir, relativeFile),
    };
  });
}

function isServerBusy(error: unknown): error is Error {
  return error instanceof WorkerPoolLimitError || error instanceof ProjectBuildLimitError;
}

function throwProjectDiscoveryFailure(ctx: HandlerContext, error: unknown): never {
  logger.warn("Primitive discovery failed (will retry)", {
    projectSlug: ctx.projectSlug,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  // It says when to try again.
  if (isServerBusy(error)) throw error;
  throw INITIALIZATION_ERROR.create({
    detail: `Runtime discovery failed: ${error instanceof Error ? error.message : String(error)}`,
    cause: error,
  });
}

/** A nested discovery may only join work that cannot queue behind its caller. */
function joinDiscovery(record: DiscoveryRecord): Promise<DiscoveryResult> {
  if (requiresImmediateWorkerAdmission() && !record.immediateAdmission && !record.completed) {
    throw new WorkerPoolLimitError("worker_busy", "Project discovery is already in progress");
  }
  return record.promise;
}

/**
 * Wait until another invocation's discovery settles. Its failure belongs to
 * that invocation, which reports it; the waiter re-reads the cache slot and
 * decides for its own source generation.
 */
async function waitForDiscoveryOwner(
  record: DiscoveryRecord,
): Promise<{ failed: false } | { failed: true; error: unknown }> {
  const promise = joinDiscovery(record);
  try {
    await promise;
    return { failed: false };
  } catch (error) {
    // Reported by the owner.
    return { failed: true, error };
  }
}

/** Build a discovery cache key that incorporates the release/version. */
function discoveryKey(ctx: HandlerContext): string {
  const registryScope = tryGetRegistryScopeContext();
  if (registryScope) {
    return registryScope.scopeId;
  }

  const projectIdentity = ctx.projectId ?? ctx.projectSlug ?? ctx.projectDir;
  const environment = ctx.enriched?.environment ?? ctx.resolvedEnvironment ??
    (ctx.releaseId ? "production" : "preview");

  if (environment === "production") {
    return ctx.releaseId
      ? `${projectIdentity}:release:${ctx.releaseId}`
      : `${projectIdentity}:production:unreleased`;
  }

  const branch = ctx.requestContext?.branch ?? ctx.enriched?.branch ?? ctx.parsedDomain?.branch ??
    "main";
  return `${projectIdentity}:preview:${branch}`;
}

/** Whether the source is a release, which cannot change under a cached result. */
export function shouldCacheCompletedDiscovery(ctx: HandlerContext): boolean {
  const registryScope = tryGetRegistryScopeContext();
  if (registryScope) {
    return registryScope.immutable;
  }

  const environment = ctx.enriched?.environment ?? ctx.resolvedEnvironment ??
    (ctx.releaseId ? "production" : "preview");
  return environment === "production" && !!ctx.releaseId;
}

/**
 * Modules only the server itself can evaluate. They are left out where the
 * server evaluates no project code: one could import an agent or a tool.
 */
const HOST_ONLY_DISCOVERY_DIRS = {
  workflowDirs: [],
  taskDirs: [],
  scheduleDirs: [],
  webhookDirs: [],
};

/** What a project worker runs. Each has workers of its own, within the limits of the project. */
const WORKER_SCOPES = ["agents", "tasks", "evals", "middleware", "workflows"] as const;
type WorkerScope = (typeof WORKER_SCOPES)[number];

function workerScope(scope: WorkerScope, key: string): string {
  return `${scope}:${key}`;
}

/** The pool scope of the workers that run one part of the project's current source. */
export function getProjectWorkerScope(ctx: HandlerContext, scope: WorkerScope): string {
  return workerScope(scope, discoveryKey(ctx));
}

async function hasUndescribedModule({ errors }: DiscoveryResult): Promise<boolean> {
  if (!isAgentIsolationEnabled()) return false;
  const { isUndescribedModule } = await import("./project-worker-discovery.ts");
  return errors.some(({ error }) => isUndescribedModule(error));
}

async function createWorkerDiscoveryOptions(ctx: HandlerContext, key: string) {
  const { createProjectWorkerModuleLoader } = await import("./project-worker-discovery.ts");
  return { loadAgentModule: createProjectWorkerModuleLoader(ctx, workerScope("agents", key)) };
}

/**
 * Run primitive discovery (agents, tools) for a project if not already done.
 * Must be called within a runWithContext scope so the VFS can resolve
 * the correct remote project files and the agent registry uses the
 * correct project scope.
 */
export async function ensureProjectDiscovery(
  ctx: HandlerContext,
  assertCurrent?: () => Promise<void>,
  options: { agentEntrypoint?: { path: string } } = {},
): Promise<DiscoveryResult> {
  await assertCurrent?.();
  const hostExecutionAllowed = !requiresIsolatedProjectRuntime(ctx);
  const runsAgentsInWorker = isAgentIsolationEnabled();
  if (!hostExecutionAllowed && !runsAgentsInWorker) {
    // Log the denial with its inputs. This surfaced as an undiagnosable 500 for
    // a full day because the reason never reached the response or the logs.
    logger.warn("Denied executable discovery in a shared runtime", {
      projectSlug: ctx.projectSlug,
      projectId: ctx.projectId,
      // The lever, for an operator whose runtime is meant to be the executor.
      overrideEnv: HOST_PROJECT_EXECUTION_OVERRIDE_ENV,
    });
    throw INITIALIZATION_ERROR.create({
      detail:
        "Remote executable discovery requires an isolated project runtime and cannot run in the shared host",
    });
  }

  await ctx.adapter.fs.ensureSourceSnapshotFresh?.("primitive-discovery");
  await assertCurrent?.();
  const key = discoveryKey(ctx);
  const sourceSnapshotVersion = await ctx.adapter.fs.getSourceSnapshotVersion?.();
  const cacheCompletedDiscovery = shouldCacheCompletedDiscovery(ctx) ||
    sourceSnapshotVersion !== undefined;

  const existing = discoveredProjects.get<DiscoveryRecord>(key);
  if (existing && existing.entrypointPath !== options.agentEntrypoint?.path) {
    await waitForDiscoveryOwner(existing);
    if (discoveredProjects.get(key) === existing) discoveredProjects.delete(key);
    return await ensureProjectDiscovery(ctx, assertCurrent, options);
  }
  const existingWithinRetryWindow = existing &&
    (existing.retryAt === undefined || now() < existing.retryAt);
  if (
    existingWithinRetryWindow &&
    (sourceSnapshotVersion === undefined ||
      existing.sourceSnapshotVersion === sourceSnapshotVersion)
  ) {
    return joinDiscovery(existing);
  }

  let sourceFingerprint: string | undefined;
  try {
    sourceFingerprint = await ctx.adapter.fs.getSourceSnapshotFingerprint?.();
  } catch (error) {
    throwProjectDiscoveryFailure(ctx, error);
  }
  const currentSourceSnapshotVersion = await ctx.adapter.fs.getSourceSnapshotVersion?.();
  if (currentSourceSnapshotVersion !== sourceSnapshotVersion) {
    // The adapter invalidates a fingerprint when its snapshot changes during
    // hashing. Restart from the current generation so the fallback namespace
    // and completed record cannot be labeled with the stale generation.
    return await ensureProjectDiscovery(ctx, assertCurrent, options);
  }

  // Fingerprinting is asynchronous. A scope eviction or newer invocation can
  // replace this key while the hash is pending. Join a replacement only when
  // its concrete fingerprint proves it owns the same source bytes.
  const currentExisting = discoveredProjects.get<DiscoveryRecord>(key);
  // Fingerprinting awaited tenant data. A different selection may now own this source's registry.
  if (currentExisting && currentExisting.entrypointPath !== options.agentEntrypoint?.path) {
    await waitForDiscoveryOwner(currentExisting);
    if (discoveredProjects.get(key) === currentExisting) discoveredProjects.delete(key);
    return await ensureProjectDiscovery(ctx, assertCurrent, options);
  }
  if (currentExisting === undefined && existing?.discardedAfterCompletion === true) {
    return await ensureProjectDiscovery(ctx, assertCurrent, options);
  }
  if (currentExisting !== existing) {
    if (
      currentExisting &&
      sourceFingerprint !== undefined &&
      currentExisting.sourceFingerprint === sourceFingerprint &&
      (currentExisting.retryAt === undefined || now() < currentExisting.retryAt)
    ) {
      return joinDiscovery(currentExisting);
    }
    if (
      currentExisting &&
      sourceSnapshotVersion === undefined &&
      currentExisting.sourceSnapshotVersion === undefined &&
      sourceFingerprint === undefined &&
      currentExisting.sourceFingerprint === undefined &&
      (currentExisting.retryAt === undefined || now() < currentExisting.retryAt)
    ) {
      // Legacy adapters expose neither source identity hook. Preserve their
      // original in-flight deduplication; the owner still discards this record
      // after completion because it cannot safely cache a mutable snapshot.
      return joinDiscovery(currentExisting);
    }
    if (
      currentExisting &&
      (sourceFingerprint === undefined || currentExisting.sourceFingerprint === undefined)
    ) {
      // Without a concrete fingerprint, preserve generation isolation. Wait
      // for the invocation that won this cache slot, then re-evaluate this
      // adapter's own generation instead of overwriting an in-flight record.
      const owner = await waitForDiscoveryOwner(currentExisting);
      if (owner.failed && currentExisting.sourceSnapshotVersion === sourceSnapshotVersion) {
        // The same generation reads the same source: share the owner's failure
        // instead of repeating a discovery that already failed.
        throw owner.error;
      }
      const settledExisting = discoveredProjects.get<DiscoveryRecord>(key);
      if (settledExisting !== currentExisting) {
        if (
          settledExisting === undefined &&
          currentExisting.discardedAfterCompletion === true
        ) {
          return await ensureProjectDiscovery(ctx, assertCurrent, options);
        }
        throwProjectDiscoveryFailure(
          ctx,
          new Error("Primitive discovery cache changed while awaiting the current generation"),
        );
      }
      return await ensureProjectDiscovery(ctx, assertCurrent, options);
    }
    throwProjectDiscoveryFailure(
      ctx,
      new Error("Primitive discovery cache changed while the source fingerprint was computed"),
    );
  }
  if (
    existing &&
    (existing.retryAt === undefined || now() < existing.retryAt) &&
    sourceFingerprint !== undefined &&
    existing.sourceFingerprint === sourceFingerprint
  ) {
    return joinDiscovery(existing);
  }

  const discovery: DiscoveryRecord = {
    immediateAdmission: requiresImmediateWorkerAdmission(),
    entrypointPath: options.agentEntrypoint?.path,
    sourceSnapshotVersion,
    sourceFingerprint,
    promise: (async () => {
      return await runWithRegistryTransaction(async () => {
        const { discoverAll } = await import("#veryfront/discovery");
        const { agentRegistry } = await import(
          "#veryfront/agent/composition/composition.ts"
        );
        const { clearMCPRegistry } = await import("#veryfront/mcp/registry.ts");
        const { workflowRegistry } = await import("#veryfront/workflow/registry.ts");

        // Clear stale entries in a transaction-local copy. Concurrent runs keep
        // using the prior live registry until discovery succeeds and the staged
        // replacement is committed atomically.
        // Keep the content-aware transpile cache: preview discovery runs on every
        // API request, and clearing it would import unchanged modules under new
        // temporary URLs that the runtime's ESM module map cannot unload.
        clearTrackedAgents();
        agentRegistry.clear();
        // Tools, resources and prompts deleted from a running preview must stop
        // resolving (agent starters would otherwise keep showing a deleted prompt),
        // and so must deleted workflows. Mirrors the one-shot runtime path.
        clearMCPRegistry();
        workflowRegistry.clear();

        // Adapter generations are process-local: a freshly authorized adapter
        // can read identical bytes under a new version. Reuse compiled modules
        // for the same complete source fingerprint, while preserving generation
        // isolation when the adapter cannot prove content identity. The complete
        // fingerprint also catches newly added extensionless import candidates.
        const cacheNamespace = sourceFingerprint !== undefined
          ? `${key}:content:${sourceFingerprint}`
          : sourceSnapshotVersion === undefined
          ? key
          : `${key}:snapshot:${sourceSnapshotVersion}`;
        const discoveryOptions = createProjectDiscoveryConfig({
          projectDir: ctx.projectDir,
          agentEntrypoint: options.agentEntrypoint,
          cacheNamespace,
          config: ctx.config,
          fsAdapter: ctx.adapter.fs,
          // The requiresIsolatedProjectRuntime guard at the top of this function decides it.
          ...(hostExecutionAllowed ? { allowHostProjectCodeExecution: true } : {}),
        });
        // Runs and resumes never use evals, and eval execution discovers them
        // itself (src/eval/discovery.ts). Importing them here puts eval-only
        // side effects, such as reading fixtures by a CWD-relative path, on
        // every agent turn. The configured evalDirs still mark those
        // directories as server-only elsewhere.
        await assertCurrent?.();
        const result = await discoverAll({
          ...discoveryOptions,
          assertCurrent,
          evalDirs: [],
          ...(runsAgentsInWorker
            ? { ...HOST_ONLY_DISCOVERY_DIRS, ...await createWorkerDiscoveryOptions(ctx, key) }
            : {}),
        }).catch((error) => {
          // Every request that waits for this discovery gets the typed cause.
          throw error instanceof DiscoveryUnavailableError ? error.cause : error;
        });
        await assertCurrent?.();
        if (runsAgentsInWorker) {
          const { checkAgentWhenStarted } = await import(
            "#veryfront/agent/hosted/worker-agent-stand-ins.ts"
          );
          for (const agent of result.agents.values()) checkAgentWhenStarted(agent);
        }
        const shouldWarnOnEmptyAiDiscovery = discoveryOptions.toolDirs.length > 0 ||
          discoveryOptions.agentDirs.length > 0;

        const logData = {
          projectSlug: ctx.projectSlug,
          releaseId: ctx.releaseId,
          agents: result.agents.size,
          tools: result.tools.size,
          errors: result.errors.length,
        };

        if (result.errors.length > 0) {
          logger.warn("Primitive discovery completed with errors", {
            ...logData,
            failures: summarizeDiscoveryFailures(result.errors, ctx.projectDir),
            omittedErrors: Math.max(0, result.errors.length - MAX_DISCOVERY_FAILURES_TO_LOG),
          });
        } else if (
          result.agents.size === 0 && result.tools.size === 0 && shouldWarnOnEmptyAiDiscovery
        ) {
          logger.debug("Primitive discovery found 0 agents and 0 tools", logData);
        } else {
          logger.debug("Primitive discovery completed", logData);
        }

        return result;
      });
    })(),
  };

  discoveredProjects.set(key, discovery);

  try {
    const result = await discovery.promise;
    discovery.completed = true;
    if (result.errors.length > 0) {
      if (shouldCacheCompletedDiscovery(ctx)) {
        discovery.undescribed = await hasUndescribedModule(result);
        discovery.retryAt = now() +
          (discovery.undescribed && !existing?.undescribed
            ? UNDESCRIBED_MODULE_RETRY_MS
            : PRODUCTION_DISCOVERY_ERROR_RETRY_MS);
      } else {
        // Mutable sources retry at once: the failing file may already be fixed.
        const current = discoveredProjects.get<DiscoveryRecord>(key);
        if (current === discovery) {
          discovery.discardedAfterCompletion = true;
          discoveredProjects.delete(key);
        }
      }
    }
    return result;
  } catch (error) {
    discovery.completed = true;
    // A superseded generation may already own this key. Delete only our own
    // record so the newer discovery remains reusable after it completes.
    const current = discoveredProjects.get<DiscoveryRecord>(key);
    if (current === discovery) {
      // Tell a waiting generation that the slot is free through this owner's
      // own cleanup, so it discovers its own source instead of failing.
      discovery.discardedAfterCompletion = true;
      discoveredProjects.delete(key);
    }
    return throwProjectDiscoveryFailure(ctx, error);
  } finally {
    if (!cacheCompletedDiscovery) {
      const current = discoveredProjects.get(key);
      if (current === discovery) {
        discoveredProjects.delete(key);
      }
    }
  }
}

interface SkillDiscoveryRecord {
  sourceSnapshotVersion?: number;
  promise: Promise<void>;
  /** Set when the result has errors: rediscover once the clock reaches it. */
  retryAt?: number;
}

/** Skills published without running project code, by registry scope. */
const discoveredSkills = new LRUCacheAdapter({ maxEntries: 1000 });
registerRegistryScopeEvictionListener((scopeId) => discoveredSkills.delete(scopeId));

/**
 * Publish a project's skills without running its code, if not already done for
 * the current source. Needs no host-execution capability.
 *
 * Must be called within a runWithContext scope. A request without a project
 * scope is rejected, because its skills would land in a registry that other
 * projects read.
 */
export async function ensureProjectSkills(ctx: HandlerContext): Promise<void> {
  await ctx.adapter.fs.ensureSourceSnapshotFresh?.("project-skills");
  const scope = tryGetRegistryScopeContext();
  if (!scope) {
    throw INITIALIZATION_ERROR.create({ detail: "Skill discovery requires a project scope" });
  }
  // A release cannot change, so its result holds for every adapter generation.
  const sourceSnapshotVersion = scope.immutable
    ? undefined
    : await ctx.adapter.fs.getSourceSnapshotVersion?.();

  const existing = discoveredSkills.get<SkillDiscoveryRecord>(scope.scopeId);
  if (
    existing && existing.sourceSnapshotVersion === sourceSnapshotVersion &&
    (existing.retryAt === undefined || now() < existing.retryAt)
  ) {
    return await existing.promise;
  }

  const record: SkillDiscoveryRecord = {
    sourceSnapshotVersion,
    promise: publishProjectSkills(ctx).then((errors) => {
      if (errors === 0) return;
      // A release cannot change, so keep its result for a while. Other sources
      // retry at once: the failing file may already be fixed.
      if (scope.immutable) record.retryAt = now() + PRODUCTION_DISCOVERY_ERROR_RETRY_MS;
      else forget();
    }),
  };
  const forget = () => {
    if (discoveredSkills.get(scope.scopeId) === record) discoveredSkills.delete(scope.scopeId);
  };
  // Without a version, a changeable source cannot prove a result is current.
  if (scope.immutable || sourceSnapshotVersion !== undefined) {
    discoveredSkills.set(scope.scopeId, record);
  }

  try {
    await record.promise;
  } catch (error) {
    forget();
    throwProjectDiscoveryFailure(ctx, error);
  }
}

/** Discover and publish the skills; returns how many files failed. */
async function publishProjectSkills(ctx: HandlerContext): Promise<number> {
  const { errors, skills } = await discoverProjectSkills(createProjectDiscoveryConfig({
    projectDir: ctx.projectDir,
    config: ctx.config,
    fsAdapter: ctx.adapter.fs,
  }));
  const logData = { projectSlug: ctx.projectSlug, releaseId: ctx.releaseId, skills: skills.size };
  if (errors.length > 0) {
    logger.warn("Skill discovery completed with errors", {
      ...logData,
      failures: summarizeDiscoveryFailures(errors, ctx.projectDir),
      omittedErrors: Math.max(0, errors.length - MAX_DISCOVERY_FAILURES_TO_LOG),
    });
  } else {
    logger.debug("Skill discovery completed", logData);
  }
  return errors.length;
}

/**
 * Drop completed and in-flight discovery records for every source scope owned
 * by a project. The next scoped request rebuilds registries transactionally
 * from its current source snapshot.
 */
export function clearProjectDiscoveryCacheForProject(projectId: string): void {
  for (const records of [discoveredProjects, discoveredSkills]) {
    for (const key of records.keys()) {
      if (key === projectId || key.startsWith(`${projectId}:`)) records.delete(key);
    }
  }
}

/** Retire the completed discovery promise owned by one invocation scope. */
export function clearProjectDiscoveryCacheForScope(scopeId: string): void {
  for (const scope of WORKER_SCOPES) evictWorkerScopeIfPresent(workerScope(scope, scopeId));
  for (const key of discoveredProjects.keys()) {
    if (key === scopeId || key.startsWith(`${scopeId}:agent-entrypoint:`)) {
      discoveredProjects.delete(key);
    }
  }
}
