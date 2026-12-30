import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type {
  Agent,
  AgentGenerateInput,
  AgentResponse,
  AgentStreamInput,
  AgentStreamResult,
} from "./types.ts";

interface AgentRequestCalls {
  readonly hasMemory: boolean;
  generate: (input: AgentGenerateInput) => Promise<AgentResponse>;
  stream: (input: AgentStreamInput) => Promise<AgentStreamResult>;
}

const requestCalls = createPrivateWeakStore<object, AgentRequestCalls>();

/** @internal Factory-owned invocation functions that use request-local memory. */
export function registerAgentRequestCalls(agent: Agent, calls: AgentRequestCalls): void {
  requestCalls.set(agent, calls);
}

/** @internal Handlers use factory dispatch even for stateless agents. */
export function getAgentRequestCalls(agent: Agent): AgentRequestCalls | undefined {
  return requestCalls.get(agent);
}

/** @internal Only divert composed calls when the instance would retain history. */
export function getAgentInvocationCalls(agent: Agent): AgentRequestCalls | undefined {
  const calls = requestCalls.get(agent);
  return calls?.hasMemory ? calls : undefined;
}

/** @internal Run one self-contained input, preserving custom agents' own dispatch. */
export function generateAgentInvocation(
  agent: Agent,
  input: AgentGenerateInput,
): Promise<AgentResponse> {
  const generate = getAgentInvocationCalls(agent)?.generate;
  return generate ? generate(input) : agent.generate(input);
}
