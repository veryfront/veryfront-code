/** Describes a workflow definition as data and keeps the project code the description refers to. */
import type { Agent, AgentOutputSchema } from "#veryfront/agent/types.ts";
import { NOT_SUPPORTED } from "#veryfront/errors";
import type {
  JsonSchema,
  JsonSchemaValidationFunction,
  Schema,
} from "#veryfront/extensions/schema/index.ts";
import {
  compileJsonSchemaValidator,
  isOptionalSchema,
  schemaToInputJsonSchema,
  schemaToJsonSchema,
} from "#veryfront/schemas/json-schema.ts";
import { isContractSchema } from "#veryfront/schemas/schema-input.ts";
import { schemaIdentitySha256 } from "#veryfront/schemas/schema-identity.ts";
import { MAX_SCHEMA_VALIDATION_ERRORS } from "#veryfront/schemas/validation-errors.ts";
import type { Tool } from "#veryfront/tool/types.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import { captureWorkflowDefinition } from "../executor/workflow-definition-snapshot.ts";
import type {
  RetryConfig,
  WorkflowDefinition,
  WorkflowNode,
  WorkflowNodeConfig,
} from "../types.ts";
import {
  type DataOrFunction,
  type DefinitionSkeleton,
  type FunctionReference,
  type NodeConfigSkeleton,
  type NodeSkeleton,
  PLAIN_NODE_SETTINGS,
  type RetrySkeleton,
  type SchemaAnswer,
  type SchemaReference,
  toCallJson,
  type ToolReference,
  WORKFLOW_CALL_PROTOCOL_VERSION,
  type WorkflowCallKind,
  type WorkflowSkeletonMessage,
} from "./protocol.ts";

export interface DescribeWorkflowOptions {
  /**
   * The id under which the project registered an agent object that a step holds. Steps can only
   * name agents that are registered, because an agent runs outside the workflow's process.
   */
  registeredAgentId?: (agent: Agent) => string | undefined;
}

/** Project code that a reference stands for. */
export interface ProjectCallable {
  call: WorkflowCallKind;
  run: (args: unknown[]) => unknown;
  /** Whether a promise it returns is awaited. Other functions must answer at once. */
  mayBeAsync: boolean;
  returnsSteps: boolean;
}

export interface DescribedWorkflow {
  message: WorkflowSkeletonMessage;
  callables: ReadonlyMap<string, ProjectCallable>;
}

type AnyFunction = (...args: never[]) => unknown;

const MAX_ISSUE_TEXT_CODE_UNITS = 65_536;

/** Whether JSON returns the same value. Absent properties are the only thing it may drop. */
function isPlainJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) return value.every(isPlainJson);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every((key) => {
    const item: unknown = Reflect.get(value, key);
    return typeof key === "string" && (item === undefined || isPlainJson(item));
  });
}

function schemaDocument(convert: () => JsonSchema | undefined): JsonSchema | undefined {
  try {
    return convert();
  } catch {
    // The schema still validates; it only has no JSON Schema form to report.
    return undefined;
  }
}

function checkSchema(schema: Schema<unknown>, value: unknown): SchemaAnswer {
  const result = schema.safeParse(value);
  if (result.success) return { success: true, data: result.data };
  return {
    success: false,
    // A workflow reports no more than this, and a large input can have an issue for each entry.
    issues: (result.issues ?? []).slice(0, MAX_SCHEMA_VALIDATION_ERRORS)
      .map(({ path, message, code }) => ({ path, message, code })),
    ...(result.error instanceof Error
      ? { message: result.error.message.slice(0, MAX_ISSUE_TEXT_CODE_UNITS) }
      : {}),
  };
}

async function checkJsonSchema(
  validate: JsonSchemaValidationFunction,
  value: unknown,
): Promise<SchemaAnswer> {
  const result = await validate(value);
  if (result.success) return { success: true, data: result.value };
  return {
    success: false,
    issues: result.errors.slice(0, MAX_SCHEMA_VALIDATION_ERRORS).map((issue) => ({
      path: issue.instancePath.split("/").slice(1),
      message: issue.message ?? `failed ${issue.keyword}`,
      code: issue.keyword,
    })),
  };
}

/** Walks one captured definition or step list. A reference is the path of the field it stands for. */
class SkeletonWriter {
  readonly callables = new Map<string, ProjectCallable>();
  readonly #schemas: SchemaReference[] = [];

  constructor(private readonly options: DescribeWorkflowOptions) {}

  async finish(skeleton: DefinitionSkeleton | NodeSkeleton[]): Promise<DescribedWorkflow> {
    for (const schema of this.#schemas) {
      const sha256 = schema.document && await schemaIdentitySha256(schema.document);
      if (sha256) schema.sha256 = sha256;
    }
    const label = "Workflow description";
    const text = toCallJson(skeleton, label)!;
    const message: WorkflowSkeletonMessage = {
      version: WORKFLOW_CALL_PROTOCOL_VERSION,
      skeleton: text,
      sha256: await computeHash(text),
    };
    // Quotes in the text take more room once it is part of the message.
    toCallJson(message, label);
    return { message, callables: this.callables };
  }

  definition(definition: WorkflowDefinition, path: string): DefinitionSkeleton {
    const at = (field: string) => `${path}${field}`;
    const { id, description, version, timeout, introspect, integrationRequirements } = definition;
    // The workflow executor calls the `output` of a run without a receiver, and that of a nested
    // workflow with its definition.
    const outputReceiver = path === "" ? undefined : definition;
    return {
      id,
      description,
      version,
      timeout,
      introspect,
      integrationRequirements,
      retry: this.#retry(definition.retry, at("retry")),
      inputSchema: this.#schema(definition.inputSchema, at("inputSchema")),
      outputSchema: this.#schema(definition.outputSchema, at("outputSchema")),
      output: this.#optional(definition.output, outputReceiver, at("output"), "context", false),
      onComplete: this.#optional(
        definition.onComplete,
        definition,
        at("onComplete"),
        "completion",
        true,
      ),
      onError: this.#optional(definition.onError, definition, at("onError"), "failure", true),
      steps: typeof definition.steps === "function"
        ? this.#function(definition.steps, definition, at("steps"), "builder", false, true)
        : this.nodes(definition.steps, at("steps")),
    };
  }

  nodes(nodes: readonly WorkflowNode[], path: string): NodeSkeleton[] {
    return nodes.map((node, index) => this.#node(node, `${path}/${index}`));
  }

  #node(node: WorkflowNode, path: string): NodeSkeleton {
    return {
      id: node.id,
      ...(node.dependsOn ? { dependsOn: [...node.dependsOn] } : {}),
      config: this.#config(node, `${path}/`),
    };
  }

  #config(node: WorkflowNode, path: string): NodeConfigSkeleton {
    const config = node.config;
    const values: Record<string, unknown> = { ...config };
    const skeleton: NodeConfigSkeleton = {
      type: config.type,
      settings: Object.fromEntries(
        PLAIN_NODE_SETTINGS.filter((name) => values[name] !== undefined)
          .map((name) => [name, values[name]]),
      ),
      retry: this.#retry(config.retry, `${path}retry`),
      fields: {},
      lists: {},
    };
    const field = (name: string, call: WorkflowCallKind = "context", mayBeAsync = true) => {
      // The workflow executor calls the `input` of a step without a receiver.
      const receiver = config.type === "step" && name === "input" ? undefined : config;
      const value = this.#dataOrFunction(
        values[name],
        receiver,
        `${path}${name}`,
        call,
        mayBeAsync,
      );
      if (value) skeleton.fields[name] = value;
    };
    field("skip");
    this.#typeFields(node, config, path, skeleton, field);
    return skeleton;
  }

  #typeFields(
    node: WorkflowNode,
    config: WorkflowNodeConfig,
    path: string,
    skeleton: NodeConfigSkeleton,
    field: (name: string, call?: WorkflowCallKind, mayBeAsync?: boolean) => void,
  ): void {
    const list = (name: string, nodes: WorkflowNode[]) => {
      skeleton.lists[name] = this.nodes(nodes, `${path}${name}`);
    };
    switch (config.type) {
      case "step":
        field("input");
        if (config.agent !== undefined) skeleton.agent = this.#agent(node.id, config.agent);
        if (config.tool !== undefined) skeleton.tool = this.#tool(config.tool, `${path}tool`);
        skeleton.outputSchema = this.#agentOutputSchema(
          config.outputSchema,
          `${path}outputSchema`,
        );
        return;
      case "parallel":
        list("nodes", config.nodes);
        return;
      case "branch":
        field("condition");
        list("then", config.then);
        if (config.else) list("else", config.else);
        return;
      case "wait":
        field("payload");
        field("runIds");
        skeleton.responseSchema = this.#schema(config.responseSchema, `${path}responseSchema`);
        return;
      case "subWorkflow":
        field("input");
        field("output", "value", false);
        skeleton.workflow = typeof config.workflow === "string"
          ? config.workflow
          : this.definition(config.workflow, `${path}workflow/`);
        return;
      case "map":
        field("items");
        skeleton.processor = "steps" in config.processor
          ? {
            kind: "workflow",
            workflow: this.definition(config.processor, `${path}processor/`),
          }
          : { kind: "node", node: this.#node(config.processor, `${path}processor`) };
        return;
      case "loop":
        field("while", "loop");
        field("onMaxIterations", "loop");
        field("onComplete", "loop");
        if (typeof config.steps === "function") {
          skeleton.fields.steps = this.#function(
            config.steps,
            config,
            `${path}steps`,
            "loop",
            false,
            true,
          );
        } else {
          list("steps", config.steps);
        }
    }
  }

  #function(
    fn: AnyFunction,
    receiver: unknown,
    ref: string,
    call: WorkflowCallKind,
    mayBeAsync: boolean,
    returnsSteps = false,
  ): FunctionReference {
    this.callables.set(ref, {
      call,
      mayBeAsync,
      returnsSteps,
      run: (args) => Reflect.apply(fn, receiver, args),
    });
    return { kind: "function", ref, call };
  }

  #optional(
    fn: AnyFunction | undefined,
    receiver: unknown,
    ref: string,
    call: WorkflowCallKind,
    mayBeAsync: boolean,
  ): FunctionReference | undefined {
    return fn && this.#function(fn, receiver, ref, call, mayBeAsync);
  }

  #dataOrFunction(
    value: unknown,
    receiver: unknown,
    ref: string,
    call: WorkflowCallKind,
    mayBeAsync: boolean,
  ): DataOrFunction | undefined {
    if (value === undefined) return undefined;
    if (typeof value === "function") {
      return this.#function(value as AnyFunction, receiver, ref, call, mayBeAsync);
    }
    if (!isPlainJson(value)) {
      throw NOT_SUPPORTED.create({ detail: `Workflow field "${ref}" holds data that is not JSON` });
    }
    return { kind: "data", value };
  }

  #retry(retry: RetryConfig | undefined, path: string): RetrySkeleton | undefined {
    if (!retry) return undefined;
    const { retryIf, ...settings } = retry;
    return {
      ...settings,
      retryIf: this.#optional(retryIf, retry, `${path}/retryIf`, "retry", false),
    };
  }

  #schema(schema: Schema<unknown> | undefined, ref: string): SchemaReference | undefined {
    if (schema === undefined) return undefined;
    if (typeof schema?.safeParse !== "function") {
      throw NOT_SUPPORTED.create({ detail: `Workflow field "${ref}" is not a schema` });
    }
    this.callables.set(ref, {
      call: "value",
      mayBeAsync: false,
      returnsSteps: false,
      run: ([value]) => checkSchema(schema, value),
    });
    const reference: SchemaReference = {
      kind: "schema",
      ref,
      optional: isOptionalSchema(schema),
      document: schemaDocument(() => schemaToJsonSchema(schema)),
      inputDocument: schemaDocument(() => schemaToInputJsonSchema(schema)),
    };
    this.#schemas.push(reference);
    return reference;
  }

  /** Agents also accept a JSON Schema document, which is checked here like any other schema. */
  #agentOutputSchema(
    schema: AgentOutputSchema | undefined,
    ref: string,
  ): SchemaReference | undefined {
    if (schema === undefined || isContractSchema(schema)) return this.#schema(schema, ref);
    const document = schema as JsonSchema;
    let validate: JsonSchemaValidationFunction;
    try {
      validate = compileJsonSchemaValidator(document);
    } catch (cause) {
      // Refused here, because a check comes after the agent ran its tools.
      throw NOT_SUPPORTED.create({
        detail: `Workflow field "${ref}" is a JSON Schema that cannot be compiled`,
        cause,
      });
    }
    this.callables.set(ref, {
      call: "value",
      mayBeAsync: true,
      returnsSteps: false,
      run: ([value]) => checkJsonSchema(validate, value),
    });
    const reference: SchemaReference = {
      kind: "schema",
      ref,
      optional: false,
      document,
      inputDocument: document,
    };
    this.#schemas.push(reference);
    return reference;
  }

  #tool(tool: string | Tool, ref: string): string | ToolReference {
    if (typeof tool === "string") return tool;
    if (typeof tool.execute !== "function") {
      throw NOT_SUPPORTED.create({ detail: `Workflow field "${ref}" is not a tool` });
    }
    this.#function(tool.execute, tool, ref, "tool", true);
    return { kind: "tool", ref, id: tool.id, description: tool.description };
  }

  #agent(stepId: string, agent: string | Agent): string {
    const id = typeof agent === "string" ? agent : this.options.registeredAgentId?.(agent);
    if (id === undefined) {
      throw NOT_SUPPORTED.create({
        detail: `Step "${stepId}" holds an agent that the project does not register. ` +
          "Register the agent and use its id",
      });
    }
    return id;
  }
}

/** Describe a definition. Throws when it holds something that cannot be described. */
export async function describeWorkflowDefinition(
  definition: WorkflowDefinition,
  options: DescribeWorkflowOptions = {},
): Promise<DescribedWorkflow> {
  const writer = new SkeletonWriter(options);
  return await writer.finish(writer.definition(captureWorkflowDefinition(definition), ""));
}

/** Describe a captured step list that a builder function returned. */
export async function describeWorkflowSteps(
  steps: readonly WorkflowNode[],
  options: DescribeWorkflowOptions = {},
): Promise<DescribedWorkflow> {
  const writer = new SkeletonWriter(options);
  return await writer.finish(writer.nodes(steps, "steps"));
}
