/**
 * What a project worker needs to run agents: models that the host routes and
 * calls, and the project's skills. Kept apart from the worker script because
 * it loads the model providers, which a worker that only renders pages does
 * without.
 *
 * @module security/sandbox/worker-agent-support
 */

import {
  createWorkerHostApplicationInferenceAdmitter,
  createWorkerHostModelProvider,
  HOST_AGENT_MODEL_SERVICE,
  type HostAgentModelCall,
  isHostAgentModelControlCall,
  MAX_HOST_AGENT_MODEL_WORK_CALLS,
} from "#veryfront/agent/hosted/worker-model-bridge.ts";
import { enableHostApplicationInferenceAdmission } from "#veryfront/agent/runtime/host-application-inference-admitter.ts";
import { enableHostModelProvider } from "#veryfront/agent/runtime/host-model-resolver.ts";
import { callWorkerHost, holdWorkerRequest } from "./worker-host-call.ts";

export { applyWorkerSkillCatalog } from "#veryfront/skill/worker-catalog.ts";

/** An agent that runs here has its model routed and called by the host. */
export function enableWorkerHostModels(): void {
  const callHostAgentModel = (call: HostAgentModelCall) =>
    callWorkerHost(
      HOST_AGENT_MODEL_SERVICE,
      call,
      isHostAgentModelControlCall(call) ? undefined : MAX_HOST_AGENT_MODEL_WORK_CALLS,
    );
  enableHostModelProvider(createWorkerHostModelProvider(callHostAgentModel));
  enableHostApplicationInferenceAdmission(
    createWorkerHostApplicationInferenceAdmitter(callHostAgentModel, holdWorkerRequest),
  );
}
