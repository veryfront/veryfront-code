/**
 * Loads a project's agent and tool modules in its project worker, so that the
 * server discovers and runs them without evaluating them itself.
 *
 * @module server/handlers/request/api/project-worker-discovery
 */

import { UNKNOWN_ERROR } from "#veryfront/errors";
import { DiscoveryUnavailableError } from "#veryfront/discovery/types.ts";
import { isAbsolute, join } from "#veryfront/compat/path";
import {
  loadWorkerAgentModule,
  type RunWorkerAgentWork,
} from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import type { WorkerAgentWorkInput } from "#veryfront/agent/hosted/worker-agent-work-protocol.ts";
import { ProjectBuildLimitError } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { prepareHandlerModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { snapshotWorkerSemanticContext } from "#veryfront/routing/api/route-executor.ts";
import { deserializeWorkerError } from "#veryfront/security/sandbox/worker-error-boundary.ts";
import {
  resolveWorkerGeneration,
  snapshotWorkerGenerationIdentity,
} from "#veryfront/security/sandbox/worker-generation.ts";
import { getWorkerPool, WorkerPoolLimitError } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  getProjectEnvSnapshot,
  getTrustedProjectEnvIdentity,
  runWithTrustedProjectEnv,
} from "#veryfront/server/project-env/storage.ts";
import type { HandlerContext } from "../../types.ts";

/** A tool call may take minutes. Its run's own deadline usually ends it first. */
const TOOL_CALL_TIMEOUT_MS = 30 * 60_000;
/** Describing a module and building a system prompt hold up the start of a run. */
const PREPARATION_TIMEOUT_MS = 60_000;

/** Variables that hold the run's own credential, which stays in the server. */
const SERVER_ONLY_VARIABLES = ["VERYFRONT_API_TOKEN", "VERYFRONT_API_TOKEN_FILE"];

/** What the project worker may see of the active project environment. */
async function snapshotWorkerContext(op: WorkerAgentWorkInput["op"]) {
  // Environments of one release share its descriptions, so none of them shapes one.
  const describes = op === "describe-module";
  const projectEnv: Record<string, string> = describes ? {} : { ...getProjectEnvSnapshot() };
  for (const name of SERVER_ONLY_VARIABLES) delete projectEnv[name];
  const environment = describes ? {} : { ...getTrustedProjectEnvIdentity() };
  const context = await runWithTrustedProjectEnv(
    projectEnv,
    environment,
    () => snapshotWorkerSemanticContext({ includeSkills: false }),
  );
  return { ...context, environment };
}

/**
 * Whether the module may load on another try. A limit that restarted a shared
 * worker counts, since another request may have used it up.
 */
function isDiscoveryOverload(error: unknown): error is Error {
  return error instanceof ProjectBuildLimitError ||
    error instanceof WorkerPoolLimitError && error.budgetOutcome !== "overran";
}

type PreparedModule = Awaited<ReturnType<typeof prepareHandlerModule>>;

interface WorkerSource {
  projectDir: string;
  projectKey: string | undefined;
  scopeId: string;
}

/** Stand-ins outlive the request that discovered them, so this takes nothing of its context. */
function createWorkRunner(
  { projectDir, projectKey, scopeId }: WorkerSource,
  module: PreparedModule,
): RunWorkerAgentWork {
  return async (work, options = {}) => {
    const { projectEnv, sourceIntegrationPolicy, generation, environment } =
      await snapshotWorkerContext(work.op);
    const identity = snapshotWorkerGenerationIdentity(
      scopeId,
      JSON.stringify([environment.environmentId ?? null, generation]),
    );
    if (!identity) throw UNKNOWN_ERROR.create({ detail: "The project worker has no identity" });
    const { workerId } = await resolveWorkerGeneration("work", identity);
    const response = await getWorkerPool().execute(workerId, [projectDir], {
      type: "run-work",
      id: crypto.randomUUID(),
      kind: "agent",
      module,
      input: JSON.stringify(work),
      timeoutMs: work.op === "call-tool" ? TOOL_CALL_TIMEOUT_MS : PREPARATION_TIMEOUT_MS,
      sourceIntegrationPolicy,
      projectEnv,
      environment,
    }, {
      ...options,
      ...(projectKey === undefined ? {} : { projectKey }),
    });
    if (response.type === "error") throw deserializeWorkerError(response.error);
    if (response.type !== "work-result") {
      throw UNKNOWN_ERROR.create({ detail: "The project worker gave an unexpected response" });
    }
    return JSON.parse(response.output);
  };
}

/**
 * A module loader for discovery. `scopeId` is the pool scope of the source the
 * modules come from: runs of one source, environment and integration policy share a worker.
 */
export function createProjectWorkerModuleLoader(
  ctx: HandlerContext,
  scopeId: string,
): (file: string) => Promise<unknown> {
  const { projectDir } = ctx;
  const projectKey = ctx.projectId ?? (ctx.projectSlug ? `slug:${ctx.projectSlug}` : undefined);

  return async (file) => {
    const path = file.replace("file://", "");
    try {
      const module = await prepareHandlerModule({
        projectDir,
        modulePath: isAbsolute(path) ? path : join(projectDir, path),
        adapter: ctx.adapter,
        config: ctx.config ?? undefined,
      });
      return await loadWorkerAgentModule(
        createWorkRunner({ projectDir, projectKey, scopeId }, module),
      );
    } catch (error) {
      if (isDiscoveryOverload(error)) {
        throw new DiscoveryUnavailableError(error.message, { cause: error });
      }
      throw error;
    }
  };
}
