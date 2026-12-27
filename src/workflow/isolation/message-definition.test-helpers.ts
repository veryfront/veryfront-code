/** Builds a workflow definition whose project code is reached only with JSON messages. */
import type { Agent } from "#veryfront/agent/types.ts";
import type { Schema } from "#veryfront/extensions/schema/index.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import {
  createRemoteProjectFunction,
  createRemoteProjectSchema,
  type InvokeProjectFunction,
} from "../executor/project-callback.ts";
import type { WorkflowDefinition, WorkflowNode, WorkflowNodeConfig } from "../types.ts";
import { WorkflowInvoker } from "./invoke-definition.ts";
import {
  type ContextWrites,
  decodeProjectError,
  type DefinitionSkeleton,
  encodeCallArguments,
  type FunctionReference,
  type NodeSkeleton,
  type RetrySkeleton,
  type SchemaReference,
  type StepListRecipe,
  type ToolReference,
  WORKFLOW_CALL_PROTOCOL_VERSION,
  type WorkflowCallKind,
  type WorkflowCallReply,
} from "./protocol.ts";

function applyWrites(args: readonly unknown[], call: WorkflowCallKind, text?: string): void {
  if (text === undefined) return;
  const holder = args[call === "completion" || call === "failure" ? 1 : 0];
  const context =
    (call === "builder" ? (holder as { context: unknown }).context : holder) as Record<
      string,
      unknown
    >;
  const writes: ContextWrites = JSON.parse(text);
  for (const [key, value] of writes.set) context[key] = value;
  for (const key of writes.delete) delete context[key];
}

class MessageDefinition {
  readonly agents = new Map<string, Agent>();
  invoker!: WorkflowInvoker;

  #invoke(ref: string, call: WorkflowCallKind, within?: StepListRecipe): InvokeProjectFunction {
    return async (args, { signal }) => {
      const encoded = encodeCallArguments(call, args);
      const buildId = crypto.randomUUID();
      const request = JSON.stringify({
        version: WORKFLOW_CALL_PROTOCOL_VERSION,
        definitionSha256: this.invoker.description.sha256,
        ref,
        buildId,
        within,
        args: encoded,
      });
      const reply: WorkflowCallReply = JSON.parse(
        JSON.stringify(await this.invoker.invoke(JSON.parse(request), { signal })),
      );
      if (reply.status === "unanswered") throw decodeProjectError(reply.error);
      applyWrites(args, call, reply.contextWrites);
      if (reply.status === "threw") return { ok: false, error: decodeProjectError(reply.error) };
      const value = reply.value === undefined ? undefined : JSON.parse(reply.value);
      const sha256 = reply.stepListSha256;
      return {
        ok: true,
        value: sha256 ? this.#nodes(value, { buildId, ref, within, args: encoded, sha256 }) : value,
      };
    };
  }

  #function(reference: FunctionReference, within?: StepListRecipe) {
    return createRemoteProjectFunction(this.#invoke(reference.ref, reference.call, within));
  }

  #schema(reference: SchemaReference | undefined, within?: StepListRecipe) {
    if (!reference) return undefined;
    const { document, inputDocument, optional, ref } = reference;
    const safeParse = this.#invoke(ref, "value", within);
    return createRemoteProjectSchema({ document, inputDocument, optional, safeParse });
  }

  #retry(retry: RetrySkeleton | undefined, within?: StepListRecipe) {
    return retry && {
      ...retry,
      retryIf: retry.retryIf && this.#function(retry.retryIf, within),
    };
  }

  #tool(tool: ToolReference, within?: StepListRecipe): Tool {
    return {
      id: tool.id,
      type: "function",
      description: tool.description ?? "",
      inputSchema: {} as Schema<unknown>,
      execute: createRemoteProjectFunction(this.#invoke(tool.ref, "tool", within)),
    };
  }

  definition(skeleton: DefinitionSkeleton, within?: StepListRecipe): WorkflowDefinition {
    const { steps, output, onComplete, onError, inputSchema, outputSchema, retry } = skeleton;
    const fn = (reference?: FunctionReference) => reference && this.#function(reference, within);
    return withoutAbsent({
      ...skeleton,
      retry: this.#retry(retry, within),
      inputSchema: this.#schema(inputSchema, within),
      outputSchema: this.#schema(outputSchema, within),
      output: fn(output),
      onComplete: fn(onComplete),
      onError: fn(onError),
      steps: Array.isArray(steps) ? this.#nodes(steps, within) : fn(steps),
    }) as WorkflowDefinition;
  }

  #nodes(nodes: NodeSkeleton[], within?: StepListRecipe): WorkflowNode[] {
    return nodes.map((node) => this.#node(node, within));
  }

  #node({ config, ...node }: NodeSkeleton, within?: StepListRecipe): WorkflowNode {
    const { type, settings, retry, fields, lists, tool, agent, responseSchema } = config;
    const { workflow, processor } = config;
    return {
      ...node,
      config: withoutAbsent({
        type,
        ...settings,
        retry: this.#retry(retry, within),
        ...Object.fromEntries(
          Object.entries(fields).map(([name, field]) => [
            name,
            field.kind === "data" ? field.value : this.#function(field, within),
          ]),
        ),
        ...Object.fromEntries(
          Object.entries(lists).map(([name, list]) => [name, this.#nodes(list, within)]),
        ),
        tool: typeof tool === "object" ? this.#tool(tool, within) : tool,
        // Agents run beside the workflow, so the test hands over the registered one.
        agent: agent && (this.agents.get(agent) ?? agent),
        responseSchema: this.#schema(responseSchema, within),
        workflow: typeof workflow === "object" ? this.definition(workflow, within) : workflow,
        processor: processor?.kind === "workflow"
          ? this.definition(processor.workflow, within)
          : processor && this.#node(processor.node, within),
      }) as WorkflowNodeConfig,
    };
  }
}

function withoutAbsent<T extends object>(fields: T): T {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as T;
}

export async function messageDefinition(
  definition: WorkflowDefinition,
): Promise<WorkflowDefinition> {
  const built = new MessageDefinition();
  built.invoker = await WorkflowInvoker.create(definition, {
    registeredAgentId: (agent) => {
      built.agents.set(agent.id, agent);
      return agent.id;
    },
  });
  return built.definition(JSON.parse(built.invoker.description.skeleton));
}
