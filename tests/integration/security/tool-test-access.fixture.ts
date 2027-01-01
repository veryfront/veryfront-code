import {
  AGENT_KNOWLEDGE_SEARCH_SERVICE,
  AGENT_SANDBOX_CANCEL_SERVICE,
  AGENT_SANDBOX_REQUEST_SERVICE,
} from "#veryfront/agent/hosted/worker-agent-work-protocol.ts";
import type {
  ProjectWorker,
  ProjectWorkerOptions,
} from "#veryfront/security/sandbox/project-worker.ts";

export interface WorkerAccess {
  op: string;
  network: boolean;
  internal: boolean;
  projectServices: string[];
}

/** Record the permissions and services of each execution, excluding module discovery. */
export function observeWorkerAccess(
  worker: ProjectWorker,
  options: ProjectWorkerOptions,
  calls: WorkerAccess[],
): void {
  const { permissions: { net: network }, allowInternalEgress: internal } = options;
  const execute = worker.execute.bind(worker);
  worker.execute = (request, execution) => {
    if (request.type === "run-work") {
      const { op } = JSON.parse(request.input);
      if (op !== "describe-module") {
        const projectServices = [
          AGENT_KNOWLEDGE_SEARCH_SERVICE,
          AGENT_SANDBOX_REQUEST_SERVICE,
          AGENT_SANDBOX_CANCEL_SERVICE,
        ].filter((service) => execution?.hostServices?.[service] !== undefined);
        calls.push({ op, network, internal, projectServices });
      }
    }
    return execute(request, execution);
  };
}
