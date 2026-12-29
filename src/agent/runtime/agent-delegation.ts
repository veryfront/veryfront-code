import { markDirectToolIdentity } from "#veryfront/tool/direct-identity.ts";
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { markTrustedHostToolProvenance } from "#veryfront/tool/host-tool-provenance.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import type { Tool, ToolExecutionContext } from "../../tool/types.ts";
import { tool as createTool } from "#veryfront/tool";
import type { Agent } from "../types.ts";
import { agentAsTool, getAgent } from "../composition/index.ts";
import { type AgentToolInput, getAgentToolInputSchema } from "../schemas/index.ts";
import { AGENT_DELEGATE_TOOL_PREFIX, isProviderSafeDelegateId } from "./agent-delegation-names.ts";
import { markRuntimeLocalTool, markSkillDelegationOverridesUnsupported } from "./local-tool.ts";
import { defineSchema, getJsonValueSchema } from "#veryfront/schemas/index.ts";
import {
  CHILD_TASK_DESCRIPTION_HINT,
  resolveChildTaskDescription,
} from "../child-run/task-description.ts";

export { AGENT_DELEGATE_TOOL_PREFIX, isProviderSafeDelegateId };

export const INVOKE_AGENT_TOOL_ID = "invoke_agent";
export const CANONICAL_INVOKE_AGENT_TOOL_ID = `veryfront__${INVOKE_AGENT_TOOL_ID}`;
const applyIntrinsic = Reflect.apply;
const stringTrim = String.prototype.trim;
const NativeWeakSet = WeakSet;
const weakSetAdd = WeakSet.prototype.add;
const weakSetHas = WeakSet.prototype.has;
const frameworkInvokeAgentTools = new NativeWeakSet<object>();
const frameworkDelegateTools = new NativeWeakSet<object>();

function hasFrameworkTool<T extends object>(set: WeakSet<T>, value: T): boolean {
  return applyIntrinsic(weakSetHas, set, [value]) as boolean;
}

function markFrameworkTool<T extends object>(set: WeakSet<T>, value: T): void {
  applyIntrinsic(weakSetAdd, set, [value]);
}

/** Whether a tool is the framework-created invoke_agent from {@link createInvokeAgentTool}. */
export function isFrameworkInvokeAgentTool(value: unknown): boolean {
  return value !== null && typeof value === "object" &&
    hasFrameworkTool(frameworkInvokeAgentTools, value);
}

/** Whether a tool is a framework tool whose calls run a child agent (invoke_agent or `agent_{id}`). */
export function isFrameworkChildRunTool(value: unknown): boolean {
  return value !== null && typeof value === "object" &&
    (hasFrameworkTool(frameworkInvokeAgentTools, value) ||
      hasFrameworkTool(frameworkDelegateTools, value));
}

const getInvokeAgentInputSchema = defineSchema((v) =>
  v.object({
    agent_id: v.string()
      .min(1, "agent_id is required")
      // Local providers cannot compile the nonblank regex into a sampling grammar.
      .refine((value: string) => /\S/.test(value), "agent_id must not be blank")
      .describe("Built-in child agent type or user-defined agent id."),
    description: v.string().optional().describe(CHILD_TASK_DESCRIPTION_HINT),
    prompt: v.string().describe("Detailed instructions for the task"),
    context: v.record(v.string(), getJsonValueSchema()).default({}).describe(
      "Structured data payload containing facts, records, ids, decisions, and values the child must act on.",
    ),
  })
);

/** Resolves a registered agent by id (defaults to the global registry). */
export type DelegateAgentResolver = (id: string) => Agent | undefined;

/** Fixed-target delegate execution used by hosts with their own child-run lifecycle. */
export type DelegateAgentExecutor = (input: {
  delegateId: string;
  agent: Agent;
  toolInput: AgentToolInput;
  context?: ToolExecutionContext;
}) => Promise<unknown>;

/** Input payload for creating the generic local invoke_agent platform tool. */
export type CreateInvokeAgentToolInput = {
  /** Id of the invoking agent, excluded to prevent self-invocation. */
  selfId?: string;
  /** Override the project-scoped agent resolver (testing / custom registries). */
  resolveAgent?: DelegateAgentResolver;
};

function buildInvokeAgentPrompt(
  prompt: string,
  context: Record<string, unknown> | undefined,
): string {
  if (!context) return prompt;
  if (Object.keys(context).length === 0) return prompt;
  return `${prompt}\n\n<structured_context>\n${
    privateJsonStringify(context)
  }\n</structured_context>`;
}

/**
 * Create the generic invoke_agent platform tool for direct runtimes.
 *
 * Targets resolve lazily from the active project registry so agent discovery
 * order and HMR updates do not freeze the available child definitions.
 */
export function createInvokeAgentTool(input: CreateInvokeAgentToolInput = {}): Tool {
  const resolveAgent = input.resolveAgent ?? getAgent;
  const tool = markSkillDelegationOverridesUnsupported(
    markRuntimeLocalTool(markTrustedHostToolProvenance(createTool({
      id: CANONICAL_INVOKE_AGENT_TOOL_ID,
      description:
        "Invoke a registered project agent for a self-contained task. Select the target with agent_id and provide complete standalone instructions.",
      inputSchema: getInvokeAgentInputSchema(),
      execute(toolInput, context) {
        const agentId = toolInput.agent_id.trim();
        if (agentId === input.selfId) {
          return Promise.resolve({
            text: `Agent "${agentId}" cannot invoke itself.`,
            toolCalls: 0,
            status: "error",
          });
        }

        const target = resolveAgent(agentId);
        if (!target) {
          return Promise.resolve({
            text: `Agent "${agentId}" is not available.`,
            toolCalls: 0,
            status: "error",
          });
        }

        return agentAsTool(target, resolveChildTaskDescription(toolInput), {
          toolName: CANONICAL_INVOKE_AGENT_TOOL_ID,
          publishChildStream: true,
          toolInput,
        }).execute({
          input: buildInvokeAgentPrompt(toolInput.prompt, toolInput.context),
        }, context);
      },
    }))),
  );
  markFrameworkTool(frameworkInvokeAgentTools, tool);
  return tool;
}

/** Input payload for build agent delegate tools. */
export type BuildAgentDelegateToolsInput = {
  /** Specialist agent ids this coordinator is allowed to delegate to. */
  delegates: readonly string[];
  /** Id of the delegating agent, excluded to prevent self-delegation. */
  selfId?: string;
  /** Override the agent resolver (testing / custom registries). */
  resolveAgent?: DelegateAgentResolver;
  /** Override execution while keeping the delegate id fixed by the tool wrapper. */
  executeDelegate?: DelegateAgentExecutor;
};

const MAX_LOCAL_DELEGATION_DEPTH = 8;
// Index zero is always the coordinator, even when its ID is unknown.
const localDelegatePath = createPrivateAsyncLocalStorage<readonly (string | undefined)[]>();

function createLazyDelegateTool(
  delegateId: string,
  selfId: string | undefined,
  resolveAgent: DelegateAgentResolver,
  executeDelegate?: DelegateAgentExecutor,
): Tool {
  const tool = markDirectToolIdentity(markRuntimeLocalTool({
    id: `${AGENT_DELEGATE_TOOL_PREFIX}${delegateId}`,
    type: "function",
    description: `Delegate a self-contained subtask to the "${delegateId}" specialist agent, ` +
      `which runs with its own settings and skills. Provide a complete, standalone instruction.`,
    inputSchema: getAgentToolInputSchema(),
    execute(input, context) {
      const target = resolveAgent(delegateId);
      if (!target) {
        return Promise.resolve({
          text: `Delegate agent "${delegateId}" is not available.`,
          toolCalls: 0,
          status: "error",
        });
      }

      if (executeDelegate) {
        return executeDelegate({
          delegateId,
          agent: target,
          toolInput: input,
          context,
        });
      }

      // Each sibling inherits the same parent path and extends its own copy.
      const path = localDelegatePath.getStore() ?? [selfId];
      if (path.includes(delegateId)) {
        return Promise.resolve({
          text: `Delegation cycle detected for agent "${delegateId}".`,
          toolCalls: 0,
          status: "error",
        });
      }
      if (path.length - 1 >= MAX_LOCAL_DELEGATION_DEPTH) {
        return Promise.resolve({
          text:
            `Local delegation depth limit exceeded: maximum depth is ${MAX_LOCAL_DELEGATION_DEPTH}.`,
          toolCalls: 0,
          status: "error",
        });
      }
      return localDelegatePath.run(
        [...path, delegateId],
        () => agentAsTool(target, `Delegate to ${delegateId}`).execute(input, context),
      );
    },
  }));
  markFrameworkTool(frameworkDelegateTools, tool);
  return tool;
}

/**
 * Builds the opt-in delegate tools for a coordinator agent.
 *
 * Each entry in `delegates` becomes an `agent_{id}` tool that runs the named
 * specialist agent. Agents are resolved lazily at execution time so discovery
 * order does not matter. Self-delegation, duplicates, and ids that would
 * produce a provider-unsafe tool name are skipped defensively here; markdown
 * parsing rejects the latter two cases up front with an explicit diagnostic.
 * Returns an empty map when `delegates` is empty — i.e. an agent with no
 * `delegates` runs with no orchestration.
 *
 * Each delegated call has its own maxSteps budget. Local delegate tools reject
 * cycles and allow up to eight nested calls per branch. Hosted executors enforce
 * their own depth limit through invocation metadata. Stateful turns also reject
 * cyclic queue dependencies before waiting.
 */
export function buildAgentDelegateTools(
  input: BuildAgentDelegateToolsInput,
): Record<string, Tool> {
  const resolveAgent = input.resolveAgent ?? getAgent;
  const tools: Record<string, Tool> = {};
  const seen = new Set<string>();

  for (let index = 0; index < input.delegates.length; index++) {
    const delegateId = input.delegates[index];
    if (delegateId === undefined) continue;
    const id = applyIntrinsic(stringTrim, delegateId, []) as string;
    if (id.length === 0 || id === input.selfId || seen.has(id)) {
      continue;
    }
    if (!isProviderSafeDelegateId(id)) {
      continue;
    }
    seen.add(id);
    tools[`${AGENT_DELEGATE_TOOL_PREFIX}${id}`] = createLazyDelegateTool(
      id,
      input.selfId,
      resolveAgent,
      input.executeDelegate,
    );
  }

  return tools;
}
