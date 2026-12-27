/**
 * Loads a project's agent and tool modules in its project worker, so that the
 * server discovers and runs them without evaluating them itself.
 *
 * @module server/handlers/request/api/project-worker-discovery
 */

import { UNKNOWN_ERROR } from "#veryfront/errors";
import { isAbsolute, join } from "#veryfront/compat/path";
import {
  loadWorkerAgentModule,
  type RunWorkerAgentWork,
} from "#veryfront/agent/hosted/worker-agent-stand-ins.ts";
import { prepareHandlerModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { snapshotWorkerSemanticContext } from "#veryfront/routing/api/route-executor.ts";
import { deserializeWorkerError } from "#veryfront/security/sandbox/worker-error-boundary.ts";
import {
  resolveWorkerGeneration,
  snapshotWorkerGenerationIdentity,
} from "#veryfront/security/sandbox/worker-generation.ts";
import { getWorkerPool } from "#veryfront/security/sandbox/worker-pool.ts";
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
async function snapshotWorkerContext() {
  const projectEnv: Record<string, string> = { ...getProjectEnvSnapshot() };
  for (const name of SERVER_ONLY_VARIABLES) delete projectEnv[name];
  const environment = { ...getTrustedProjectEnvIdentity() };
  const context = await runWithTrustedProjectEnv(
    projectEnv,
    environment,
    () => snapshotWorkerSemanticContext({ includeSkills: false }),
  );
  return { ...context, environment };
}

/**
 * A module loader for discovery. `scopeId` names the source the modules come
 * from: runs of one source, environment and integration policy share a worker.
 */
export function createProjectWorkerModuleLoader(
  ctx: HandlerContext,
  scopeId: string,
): (file: string) => Promise<unknown> {
  // Stand-ins outlive this request, so they keep nothing else of its context.
  const { projectDir } = ctx;
  const projectKey = ctx.projectId ?? (ctx.projectSlug ? `slug:${ctx.projectSlug}` : undefined);

  return async (file) => {
    const path = file.replace("file://", "");
    const module = await prepareHandlerModule({
      projectDir,
      modulePath: isAbsolute(path) ? path : join(projectDir, path),
      adapter: ctx.adapter,
      config: ctx.config ?? undefined,
    });

    const run: RunWorkerAgentWork = async (work, options = {}) => {
      const { projectEnv, sourceIntegrationPolicy, generation, environment } =
        await snapshotWorkerContext();
      const identity = snapshotWorkerGenerationIdentity(`agents:${scopeId}`, generation);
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
    return await loadWorkerAgentModule(run);
  };
}
