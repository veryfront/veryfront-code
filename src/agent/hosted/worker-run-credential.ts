/**
 * The credential with which the server acts for project code in a project worker.
 *
 * The server holds it in the async context of the run. It is never part of the
 * context that authored code reads, and never sent to the worker.
 *
 * @module agent/hosted/worker-run-credential
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { PERMISSION_DENIED } from "#veryfront/errors";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";

/** Who a workflow step runs as, in the fields of a tool's context. */
type StepIdentity = Pick<
  ToolExecutionContext,
  | "projectId"
  | "projectSlug"
  | "productionMode"
  | "releaseId"
  | "branch"
  | "environmentName"
>;

interface RunCredential {
  token: string | undefined;
  /** Replaces these fields of the context. Absent when the server itself made the context. */
  readonly identity?: StepIdentity;
}

const runCredential = new AsyncLocalStorage<RunCredential>();
const apply = Reflect.apply;
const run = AsyncLocalStorage.prototype.run;
const getStore = AsyncLocalStorage.prototype.getStore;

function readBound(): RunCredential | undefined {
  return apply(getStore, runCredential, []) as RunCredential | undefined;
}

/** Bind host service authority without adding it to the authored tool context. */
export function runWithWorkerProjectCredential<T>(token: string | undefined, fn: () => T): T {
  return apply(run, runCredential, [{ token }, fn]) as T;
}

/**
 * Run a workflow step with the credential and the project of its workflow run, until the
 * step settles or `signal` aborts. They replace those of an agent run around the workflow,
 * which may be of another project, so a credential is only used with its own project.
 */
export async function runWithWorkflowStepCredential<T>(
  tenant: StepIdentity & { token: string },
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const { projectId, projectSlug, productionMode, releaseId, branch, environmentName } = tenant;
  const bound: RunCredential = {
    token: signal?.aborted ? undefined : tenant.token,
    identity: { projectId, projectSlug, productionMode, releaseId, branch, environmentName },
  };
  const end = () => {
    bound.token = undefined;
  };
  signal?.addEventListener("abort", end, { once: true });
  try {
    return await (apply(run, runCredential, [bound, fn]) as Promise<T>);
  } finally {
    signal?.removeEventListener("abort", end);
    end();
  }
}

/**
 * The context of a call that the server makes as the run, with the run's
 * credential and never one of the server itself.
 */
export function requireRunContext(
  context: ToolExecutionContext | undefined,
): ToolExecutionContext & { authToken: string } {
  const bound = readBound();
  // The results of earlier steps are fields of a workflow's context, so none of them
  // may say who the step runs as.
  const token = bound?.identity ? bound.token : bound?.token ?? context?.authToken; // NOSONAR: host-only legacy context read.
  if (typeof token !== "string" || !token) {
    throw PERMISSION_DENIED.create({ detail: "This call has no credential for the project" });
  }
  return {
    ...context,
    ...(bound?.identity ? { ...bound.identity, runId: undefined } : {}),
    authToken: token,
  };
}
