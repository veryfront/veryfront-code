/**
 * The `sandbox` setting of an agent whose code runs in a project worker.
 *
 * The worker may name a sandbox of the run's own project. The server looks the
 * sandbox up with the credential of the run before it attaches to it, and takes
 * the address of the sandbox from that lookup only.
 *
 * @module agent/hosted/worker-agent-sandbox
 */

import type { AgentConfig } from "#veryfront/agent/types.ts";
import { PERMISSION_DENIED } from "#veryfront/errors";
import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import { readBoundedJson } from "#veryfront/internal-agents/recovery-http-response.ts";
import { fetchSandboxUrl } from "#veryfront/sandbox/config.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { getTrustedProjectEnvIdentity } from "#veryfront/server/project-env/storage.ts";

const SANDBOX_LOOKUP_TIMEOUT_MS = 15_000;
const MAX_SANDBOX_LOOKUP_BYTES = 256 * 1024;

/**
 * Holds what the worker asked for. Code that reads the ordinary fields finds
 * none, and so uses a new sandbox of the run's project.
 */
const SELECTION = Symbol("veryfront.project-worker.sandbox");

export const getWorkerAgentSandboxSchema = defineSchema((v) => {
  const id = () => v.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional();
  return v.object({
    id: id(),
    sandboxId: id(),
    sessionId: id(),
    projectId: v.string().min(1).max(1024).optional(),
  }).strict();
});
type Selection = InferSchema<ReturnType<typeof getWorkerAgentSandboxSchema>>;

const getSandboxOwnerSchema = defineSchema((v) =>
  v.object({ project_id: v.string().min(1), access_scope: v.literal("project") })
);

/** The project and credential of the run that uses the agent. */
type RunSandboxAccess = {
  apiUrl?: string;
  authToken?: string;
  projectId?: string | null;
};

export function createWorkerAgentSandbox(selection: Selection): AgentConfig["sandbox"] {
  return { [SELECTION]: selection } as AgentConfig["sandbox"];
}

function refuse(detail: string): never {
  throw PERMISSION_DENIED.create({ detail });
}

async function belongsToProject(
  sandboxId: string,
  { apiUrl, authToken, projectId }: Required<RunSandboxAccess>,
): Promise<boolean> {
  const response = await fetchSandboxUrl(
    `${apiUrl.replace(/\/+$/, "")}/sandboxes/${encodeURIComponent(sandboxId)}`,
    {
      headers: { Authorization: `Bearer ${authToken}` },
      signal: AbortSignal.timeout(SANDBOX_LOOKUP_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    return false;
  }
  // An answer that is too large or not JSON names no owner.
  const answer = await readBoundedJson(response, MAX_SANDBOX_LOOKUP_BYTES).catch(() => undefined);
  const owner = getSandboxOwnerSchema().safeParse(answer);
  return owner.success && owner.data.project_id === projectId;
}

/**
 * The sandbox a run attaches to for an agent in a project worker. Undefined for
 * any other agent. Refuses a sandbox or project that is not the run's own.
 */
export async function resolveWorkerAgentSandbox(
  setting: unknown,
  run: RunSandboxAccess | undefined,
): Promise<{ sandboxId?: string; sandboxEndpoint?: string; projectId?: string } | undefined> {
  const selection = (setting as { [SELECTION]?: Selection } | null | undefined)?.[SELECTION];
  if (!selection) return undefined;
  const { projectId: named } = selection;
  const sandboxId = selection.id ?? selection.sandboxId ?? selection.sessionId;
  const { apiUrl, authToken, projectId } = run ?? {};
  if (named !== undefined) {
    const identity = getTrustedProjectEnvIdentity();
    const slug = identity?.projectId === projectId ? identity?.projectSlug : undefined;
    if (!projectId || (named !== projectId && named !== slug)) {
      refuse("An agent in a project worker can only use sandboxes of its own project");
    }
  }
  if (sandboxId === undefined) return {};
  if (!apiUrl || !authToken || !projectId) {
    refuse("This run has no credential for the sandbox of its agent");
  }
  if (!await belongsToProject(sandboxId, { apiUrl, authToken, projectId })) {
    refuse(`The run's project has no shared sandbox "${sandboxId}"`);
  }
  return { sandboxId };
}
