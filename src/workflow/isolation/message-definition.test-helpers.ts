/** Builds a workflow definition whose project code is reached only with JSON messages. */
import type { Agent } from "#veryfront/agent/types.ts";
import type { WorkflowDefinition, WorkflowNode } from "../types.ts";
import { createHostWorkflowDefinition, type SendWorkflowCall } from "./host-definition.ts";
import { WorkflowInvoker } from "./invoke-definition.ts";

/** Exchange messages with `invoker` as another process would. */
export function sendTo(invoker: WorkflowInvoker): SendWorkflowCall {
  return async (request, { signal }) =>
    JSON.parse(
      JSON.stringify(
        await invoker.invoke(JSON.parse(JSON.stringify(request)), { signal }),
      ),
    );
}

export async function messageDefinition(
  definition: WorkflowDefinition,
): Promise<WorkflowDefinition> {
  const agents = new Map<string, Agent>();
  const invoker = await WorkflowInvoker.create(definition, {
    registeredAgentId: (agent) => {
      agents.set(agent.id, agent);
      return agent.id;
    },
  });
  const built = await createHostWorkflowDefinition(invoker.description, sendTo(invoker));
  // A server finds agents in its registry. Here they stay with the steps that use them.
  const withAgent = (node: WorkflowNode): WorkflowNode => {
    const { config } = node;
    const agent = config.type === "step" && typeof config.agent === "string"
      ? agents.get(config.agent)
      : undefined;
    return agent ? { ...node, config: { ...config, agent } as WorkflowNode["config"] } : node;
  };
  return Array.isArray(built.steps) ? { ...built, steps: built.steps.map(withAgent) } : built;
}
