import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type {
  Agent,
  AgentGenerateInput,
  AgentResponse,
  AgentStreamInput,
  AgentStreamResult,
} from "./types.ts";

interface AgentRequestCalls {
  generate: (input: AgentGenerateInput) => Promise<AgentResponse>;
  stream: (input: AgentStreamInput) => Promise<AgentStreamResult>;
}

const requestCalls = createPrivateWeakStore<object, AgentRequestCalls>();

/** @internal Factory-owned invocation functions that use request-local memory. */
export function registerAgentRequestCalls(agent: Agent, calls: AgentRequestCalls): void {
  requestCalls.set(agent, calls);
}

/** @internal External agents retain their own invocation contract. */
export function getAgentRequestGenerate(agent: Agent): AgentRequestCalls["generate"] | undefined {
  return requestCalls.get(agent)?.generate;
}

/** @internal External agents retain their own invocation contract. */
export function getAgentRequestStream(agent: Agent): AgentRequestCalls["stream"] | undefined {
  return requestCalls.get(agent)?.stream;
}
