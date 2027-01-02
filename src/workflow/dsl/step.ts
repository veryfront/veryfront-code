import type { Agent, AgentOutputSchema } from "#veryfront/agent/types.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import type {
  BaseNodeConfig,
  RetryConfig,
  StepNodeConfig,
  WorkflowContext,
  WorkflowNode,
} from "../types.ts";
import { validateNodeId } from "./validation.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";

/** Options accepted by step. */
export interface StepOptions extends Omit<BaseNodeConfig, "checkpoint"> {
  agent?: string | Agent;
  tool?: string | Tool;
  input?: string | Record<string, unknown> | ((context: WorkflowContext) => unknown);
  /**
   * Schema the agent's reply must match. The checked value is the step's `data` and `object`; a
   * reply that does not match fails the step. Replaces the agent's own `outputSchema` and `answers`
   * for this step. Only an agent step can have one.
   */
  outputSchema?: AgentOutputSchema;
  checkpoint?: boolean;
  retry?: RetryConfig;
  timeout?: string | number;
  skip?: (context: WorkflowContext) => boolean | Promise<boolean>;
}

/** Create a workflow step definition. */
export function step(id: string, options: StepOptions): WorkflowNode {
  validateNodeId(id);

  const hasAgent = options.agent != null;
  const hasTool = options.tool != null;

  if (!hasAgent && !hasTool) {
    throw INVALID_ARGUMENT.create({ detail: `Step "${id}" must specify either 'agent' or 'tool'` });
  }

  if (hasAgent && hasTool) {
    throw INVALID_ARGUMENT.create({
      detail: `Step "${id}" cannot specify both 'agent' and 'tool'`,
    });
  }

  if (hasTool && options.outputSchema != null) {
    throw INVALID_ARGUMENT.create({
      detail: `Step "${id}" runs a tool, and only an agent step can have an 'outputSchema'`,
    });
  }

  const config: StepNodeConfig = {
    type: "step",
    description: options.description,
    agent: options.agent,
    tool: options.tool,
    input: options.input,
    ...(options.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }),
    checkpoint: options.checkpoint ?? hasAgent,
    retry: options.retry,
    timeout: options.timeout,
    skip: options.skip,
  };

  return { id, config };
}

/** Create a workflow step that runs an agent. */
export function agentStep(
  id: string,
  agent: string | Agent,
  options?: Omit<StepOptions, "agent" | "tool">,
): WorkflowNode {
  return step(id, { ...options, agent });
}

/** Create a workflow step that runs a tool. */
export function toolStep(
  id: string,
  tool: string | Tool,
  options?: Omit<StepOptions, "agent" | "tool" | "outputSchema">,
): WorkflowNode {
  return step(id, { ...options, tool });
}
