/**
 * Builds a workflow definition whose project code runs in another process.
 *
 * The description and every answer come from the process that runs the project's code, so nothing
 * in them is trusted. A field gets the kind of call this module expects there, whatever the
 * description says, because the kind decides which values are sent. The result passes the same
 * checks as a definition that was written in this process.
 *
 * @module
 */
import { INVALID_ARGUMENT } from "#veryfront/errors";
import type {
  JsonSchema,
  Schema,
  ValidationIssue,
  ValidationResult,
} from "#veryfront/extensions/schema/index.ts";
import type { Tool, ToolExecutionContext } from "#veryfront/tool/types.ts";
import { computeHash } from "#veryfront/utils/hash-utils.ts";
import {
  createRemoteProjectFunction,
  createRemoteProjectSchema,
  type InvokeProjectFunction,
  type ProjectFunctionReply,
} from "../executor/project-callback.ts";
import {
  captureWorkflowDefinition,
  captureWorkflowNodes,
} from "../executor/workflow-definition-snapshot.ts";
import { MAX_WORKFLOW_DEFINITION_DEPTH } from "../limits.ts";
import type { WorkflowDefinition, WorkflowNode, WorkflowNodeConfig } from "../types.ts";
import {
  assertCallJsonSize,
  assertCallRequestSize,
  decodeProjectError,
  encodeCallArguments,
  isRecord,
  MAX_WORKFLOW_REFERENCE_CODE_UNITS,
  PLAIN_NODE_SETTINGS,
  type ProjectErrorMessage,
  type StepListRecipe,
  WORKFLOW_CALL_ARGUMENTS,
  WORKFLOW_CALL_PROTOCOL_VERSION,
  type WorkflowCallKind,
  type WorkflowCallRequest,
} from "./protocol.ts";

export interface WorkflowCallOptions {
  call: WorkflowCallKind;
  /** Aborted when the caller no longer needs the answer. */
  signal?: AbortSignal;
  /** The context of a tool call. It holds the run's credential, so it must stay in this process. */
  toolContext?: ToolExecutionContext;
}

/**
 * Send one call to the process that described the workflow, and return its reply unchecked.
 *
 * Reject when there is no reply. The call then counts as interrupted and is never repeated. Limit
 * the time of every call, and settle after an abort only once the project code has stopped.
 */
export type SendWorkflowCall = (
  request: WorkflowCallRequest,
  options: WorkflowCallOptions,
) => Promise<unknown>;

type FieldValue = "function" | "data-or-function";
type FieldSpec = readonly [call: WorkflowCallKind, value: FieldValue, returns?: "context-fields"];

interface ConfigSpec {
  fields: Readonly<Record<string, FieldSpec>>;
  lists: readonly string[];
  others: readonly string[];
}

const CONTEXT_FUNCTION: FieldSpec = ["context", "function"];
const CONTEXT_VALUE: FieldSpec = ["context", "data-or-function"];
const LOOP_FUNCTION: FieldSpec = ["loop", "function"];
const LOOP_RESULT: FieldSpec = ["loop", "function", "context-fields"];

/** The parts of a node configuration that can hold project code, by its type. */
const CONFIG_SPECS: Readonly<Record<WorkflowNodeConfig["type"], ConfigSpec>> = {
  step: { fields: { input: CONTEXT_VALUE }, lists: [], others: ["agent", "tool", "outputSchema"] },
  parallel: { fields: {}, lists: ["nodes"], others: [] },
  branch: { fields: { condition: CONTEXT_FUNCTION }, lists: ["then", "else"], others: [] },
  wait: {
    fields: { payload: CONTEXT_VALUE, runIds: CONTEXT_VALUE },
    lists: [],
    others: ["responseSchema"],
  },
  subWorkflow: {
    fields: { input: CONTEXT_VALUE, output: ["value", "function"] },
    lists: [],
    others: ["workflow"],
  },
  map: { fields: { items: CONTEXT_VALUE }, lists: [], others: ["processor"] },
  loop: {
    fields: {
      while: LOOP_FUNCTION,
      onMaxIterations: LOOP_RESULT,
      onComplete: LOOP_RESULT,
      steps: LOOP_FUNCTION,
    },
    lists: ["steps"],
    others: [],
  },
};

const DEFINITION_FIELDS = [
  "id",
  "description",
  "version",
  "timeout",
  "introspect",
  "integrationRequirements",
  "retry",
  "inputSchema",
  "outputSchema",
  "output",
  "onComplete",
  "onError",
  "steps",
];
const RETRY_SETTINGS = ["maxAttempts", "initialDelay", "maxDelay", "backoff"];

function invalid(detail: string): Error {
  return INVALID_ARGUMENT.create({ detail });
}

/** Read an object that has no other fields than `keys`. */
function fieldsOf(
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw invalid(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw invalid(`${label} has an unknown field`);
  }
  // Without a prototype, a field that is absent reads as undefined whatever its name is.
  return Object.assign(Object.create(null), value);
}

function readText(value: unknown, label: string): string {
  if (typeof value !== "string") throw invalid(`${label} must be a text`);
  return value;
}

function readReference(value: unknown): string {
  if (
    typeof value !== "string" || value.length === 0 ||
    value.length > MAX_WORKFLOW_REFERENCE_CODE_UNITS
  ) {
    throw invalid("A workflow description has an invalid reference");
  }
  return value;
}

function readDocument(value: unknown, label: string): JsonSchema | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid(`${label} must be a JSON Schema document`);
  return value as JsonSchema;
}

/** Leave out absent fields. The capture of the whole definition checks what the others hold. */
function withoutAbsent<T>(fields: Record<string, unknown>): T {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as T;
}

/** The context argument a function can write to. */
function writableContext(
  call: WorkflowCallKind,
  args: readonly unknown[],
): Record<string, unknown> | undefined {
  const roles: readonly string[] = WORKFLOW_CALL_ARGUMENTS[call];
  if (call === "builder") return (args[0] as { context: Record<string, unknown> }).context;
  return args[roles.indexOf("context")] as Record<string, unknown> | undefined;
}

/** The tenant belongs to the server, and the other name would replace the object's prototype. */
function readContextKey(key: unknown): string {
  if (typeof key !== "string" || key === "_tenant" || key === "__proto__") {
    throw invalid("A workflow function changed a reserved context field");
  }
  return key;
}

/** Make the changes a function made to its copy of the context in the caller's own object. */
function applyContextWrites(
  call: WorkflowCallKind,
  args: readonly unknown[],
  text: string,
): void {
  const context = writableContext(call, args);
  const writes = fieldsOf(JSON.parse(text), ["set", "delete"], "A context change");
  if (!context || !Array.isArray(writes.set) || !Array.isArray(writes.delete)) {
    throw invalid("A workflow function reported invalid context changes");
  }
  // Read everything first, so an invalid change leaves the context as it was.
  const set = writes.set.map((entry: unknown): [string, unknown] => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw invalid("A workflow function reported invalid context changes");
    }
    return [readContextKey(entry[0]), entry[1]];
  });
  const deleted = writes.delete.map(readContextKey);
  for (const [key, value] of set) context[key] = value;
  for (const key of deleted) delete context[key];
}

function isValidationIssue(value: unknown): value is ValidationIssue {
  return isRecord(value) && typeof value.message === "string" && Array.isArray(value.path) &&
    value.path.every((part) => typeof part === "string" || typeof part === "number") &&
    (value.code === undefined || typeof value.code === "string");
}

function readSchemaAnswer(value: unknown): ValidationResult<unknown> {
  const answer = fieldsOf(value, ["success", "data", "issues", "message"], "A schema answer");
  if (answer.success === true) return { success: true, data: answer.data };
  if (
    answer.success !== false || !Array.isArray(answer.issues) ||
    !answer.issues.every(isValidationIssue)
  ) {
    throw invalid("A schema gave an invalid answer");
  }
  return {
    success: false,
    issues: answer.issues,
    error: typeof answer.message === "string" ? new Error(answer.message) : undefined,
  } as ValidationResult<unknown>;
}

type ReadValue = (value: unknown, call: SentCall) => unknown;

/** What a call sent, which is also how the list it built is found again. */
interface SentCall extends Omit<StepListRecipe, "sha256"> {
  text?: string;
  stepListSha256?: unknown;
}

const asReturned: ReadValue = (value) => value;

/** The run adds the fields of the returned value to its context. */
const asContextFields: ReadValue = (value) => {
  if (isRecord(value)) Object.keys(value).forEach(readContextKey);
  return value;
};

/** Reads one definition or step list. `within` names the list that holds its references. */
class DescriptionReader {
  constructor(
    private readonly definitionSha256: string,
    private readonly send: SendWorkflowCall,
    private readonly within?: StepListRecipe,
  ) {}

  definition(value: unknown, depth = 0): WorkflowDefinition {
    assertDepth(depth);
    const {
      retry,
      inputSchema,
      outputSchema,
      output,
      onComplete,
      onError,
      steps,
      introspect,
      ...plain
    } = fieldsOf(value, DEFINITION_FIELDS, "A workflow description");
    return withoutAbsent({
      ...plain,
      // A list that another process builds cannot be read in advance.
      introspect: Array.isArray(steps) ? introspect : undefined,
      retry: this.#retry(retry),
      inputSchema: this.#schema(inputSchema),
      outputSchema: this.#schema(outputSchema),
      output: this.#optional(output, "context"),
      onComplete: this.#optional(onComplete, "completion"),
      onError: this.#optional(onError, "failure"),
      steps: Array.isArray(steps) ? this.nodes(steps, depth + 1) : this.#builder(steps, "builder"),
    });
  }

  nodes(value: unknown, depth = 0): WorkflowNode[] {
    assertDepth(depth);
    if (!Array.isArray(value)) throw invalid("Workflow steps must be a list");
    return value.map((node) => this.#node(node, depth));
  }

  #node(value: unknown, depth: number): WorkflowNode {
    assertDepth(depth);
    const { id, dependsOn, config } = fieldsOf(
      value,
      ["id", "dependsOn", "config"],
      "A workflow step",
    );
    return withoutAbsent({
      id,
      dependsOn,
      config: this.#config(config, depth),
    });
  }

  #config(value: unknown, depth: number): WorkflowNodeConfig {
    const label = "A step configuration";
    const type = isRecord(value) ? value.type : undefined;
    if (typeof type !== "string" || !Object.hasOwn(CONFIG_SPECS, type)) {
      throw invalid(`${label} has an unknown type`);
    }
    const spec = CONFIG_SPECS[type as WorkflowNodeConfig["type"]];
    const config = fieldsOf(
      value,
      ["type", "settings", "retry", "fields", "lists", ...spec.others],
      label,
    );
    const settings = fieldsOf(config.settings, PLAIN_NODE_SETTINGS, label);
    const fields = fieldsOf(config.fields, ["skip", ...Object.keys(spec.fields)], label);
    const lists = fieldsOf(config.lists, spec.lists, label);
    if (fields.steps !== undefined && lists.steps !== undefined) {
      throw invalid("A loop has two step lists");
    }
    const built: Record<string, unknown> = { type, ...settings, retry: this.#retry(config.retry) };
    built.skip = this.#field(fields.skip, CONTEXT_FUNCTION);
    for (const [name, field] of Object.entries(spec.fields)) {
      built[name] = name === "steps" && fields.steps !== undefined
        ? this.#builder(fields.steps, "loop")
        : this.#field(fields[name], field);
    }
    for (const name of spec.lists) {
      if (lists[name] !== undefined) built[name] = this.nodes(lists[name], depth + 1);
    }
    built.agent = config.agent === undefined ? undefined : readText(config.agent, "An agent id");
    built.tool = typeof config.tool === "string" ? config.tool : this.#tool(config.tool);
    built.responseSchema = this.#schema(config.responseSchema);
    built.outputSchema = this.#schema(config.outputSchema);
    built.workflow = config.workflow === undefined || typeof config.workflow === "string"
      ? config.workflow
      : this.definition(config.workflow, depth + 1);
    built.processor = this.#processor(config.processor, depth + 1);
    return withoutAbsent(built);
  }

  #processor(value: unknown, depth: number): WorkflowNode | WorkflowDefinition | undefined {
    if (value === undefined) return undefined;
    const { kind, node, workflow } = fieldsOf(
      value,
      ["kind", "node", "workflow"],
      "A map processor",
    );
    if (kind === "workflow") return this.definition(workflow, depth);
    if (kind === "node") return this.#node(node, depth);
    throw invalid("A map processor has an unknown kind");
  }

  #field(value: unknown, [call, accepts, returns]: FieldSpec): unknown {
    if (value === undefined) return undefined;
    if (accepts === "data-or-function" && isRecord(value) && value.kind === "data") {
      return fieldsOf(value, ["kind", "value"], "Data of a step").value;
    }
    return this.#function(value, call, returns ? asContextFields : asReturned);
  }

  #optional(value: unknown, call: WorkflowCallKind) {
    return value === undefined ? undefined : this.#function(value, call);
  }

  #function(value: unknown, call: WorkflowCallKind, read: ReadValue = asReturned) {
    const reference = fieldsOf(value, ["kind", "ref", "call"], "A function reference");
    if (reference.kind !== "function" || reference.call !== call) {
      throw invalid("A function reference does not fit the field it is in");
    }
    return createRemoteProjectFunction(this.#invoke(readReference(reference.ref), call, read));
  }

  /** A function that returns a step list, whose references exist only in the list it built. */
  #builder(value: unknown, call: "builder" | "loop") {
    return this.#function(value, call, async (steps, { text, stepListSha256, ...sent }) => {
      const sha256 = text === undefined ? undefined : await computeHash(text);
      if (sha256 === undefined || sha256 !== stepListSha256) {
        throw invalid("A step list does not match its identity");
      }
      const recipe = { ...sent, sha256 };
      const nodes = new DescriptionReader(this.definitionSha256, this.send, recipe).nodes(steps);
      // Not every caller checks a list it built, and this one comes from another process.
      return captureWorkflowNodes(nodes, "Workflow steps", { allowEmpty: true });
    });
  }

  #retry(value: unknown): unknown {
    if (value === undefined) return undefined;
    const { retryIf, ...settings } = fieldsOf(value, [...RETRY_SETTINGS, "retryIf"], "Retry rules");
    return withoutAbsent({ ...settings, retryIf: this.#optional(retryIf, "retry") });
  }

  #schema(value: unknown): Schema<unknown> | undefined {
    if (value === undefined) return undefined;
    const label = "A schema reference";
    const { kind, ref, optional, document, inputDocument } = fieldsOf(
      value,
      ["kind", "ref", "optional", "document", "sha256", "inputDocument"],
      label,
    );
    if (kind !== "schema" || typeof optional !== "boolean") throw invalid(`${label} is invalid`);
    return createRemoteProjectSchema({
      optional,
      document: readDocument(document, label),
      inputDocument: readDocument(inputDocument, label),
      safeParse: this.#invoke(readReference(ref), "value", readSchemaAnswer),
    });
  }

  #tool(value: unknown): Tool | undefined {
    if (value === undefined) return undefined;
    const label = "A tool reference";
    const { kind, ref, id, description } = fieldsOf(
      value,
      ["kind", "ref", "id", "description"],
      label,
    );
    if (kind !== "tool") throw invalid(`${label} is invalid`);
    const invoke = this.#invoke(readReference(ref), "tool", asReturned);
    return {
      id: readText(id, label),
      type: "function",
      description: description === undefined ? "" : readText(description, label),
      // The tool checks its own input where it runs, and a check here must not run the tool.
      inputSchema: createRemoteProjectSchema({
        optional: true,
        safeParse: () => Promise.reject(new TypeError("A tool checks its input when it runs")),
      }),
      execute: createRemoteProjectFunction(invoke),
    };
  }

  #invoke(ref: string, call: WorkflowCallKind, read: ReadValue): InvokeProjectFunction {
    return async (args, { signal }) => {
      const sent = {
        buildId: crypto.randomUUID(),
        ref,
        ...(this.within ? { within: this.within } : {}),
        args: encodeCallArguments(call, args),
      };
      const request: WorkflowCallRequest = {
        version: WORKFLOW_CALL_PROTOCOL_VERSION,
        definitionSha256: this.definitionSha256,
        ...sent,
      };
      assertCallRequestSize(request);
      const reply = await this.send(request, {
        call,
        ...(signal ? { signal } : {}),
        ...(call === "tool" ? { toolContext: args[1] as ToolExecutionContext } : {}),
      });
      return await this.#read(reply, call, args, sent, read);
    };
  }

  /** Read a reply. Anything but a complete answer throws, so it never counts as one. */
  async #read(
    reply: unknown,
    call: WorkflowCallKind,
    args: readonly unknown[],
    sent: SentCall,
    read: ReadValue,
  ): Promise<ProjectFunctionReply> {
    const { status, value, error, stepListSha256, contextWrites } = fieldsOf(
      reply,
      ["status", "value", "error", "stepListSha256", "contextWrites"],
      "The answer of a workflow function",
    );
    if (status === "unanswered") throw decodeProjectError(error as ProjectErrorMessage);
    let answer: ProjectFunctionReply;
    if (status === "threw") {
      answer = { ok: false, error: decodeProjectError(error as ProjectErrorMessage) };
    } else if (status === "returned") {
      const text = value === undefined ? undefined : readText(value, "A returned value");
      const returned: unknown = text === undefined ? undefined : JSON.parse(text);
      answer = { ok: true, value: await read(returned, { ...sent, text, stepListSha256 }) };
    } else {
      throw invalid("A workflow function gave an answer of an unknown kind");
    }
    if (contextWrites !== undefined) {
      applyContextWrites(call, args, readText(contextWrites, "Context changes"));
    }
    return answer;
  }
}

function assertDepth(depth: number): void {
  if (depth > MAX_WORKFLOW_DEFINITION_DEPTH) {
    throw invalid("A workflow description is nested too deeply");
  }
}

/**
 * Build the definition that `message` describes. Its functions, schemas and inline tools run in
 * the process behind `send`. Agents stay ids, so the workflow takes them from the server's registry.
 */
export async function createHostWorkflowDefinition(
  message: unknown,
  send: SendWorkflowCall,
): Promise<WorkflowDefinition> {
  const label = "A workflow description";
  const { version, skeleton, sha256 } = fieldsOf(
    message,
    ["version", "skeleton", "sha256"],
    label,
  );
  if (version !== WORKFLOW_CALL_PROTOCOL_VERSION) {
    throw invalid(`${label} has an unsupported version`);
  }
  const text = readText(skeleton, label);
  assertCallJsonSize(text, label);
  const identity = await computeHash(text);
  if (identity !== sha256) throw invalid(`${label} does not match its identity`);
  const definition = new DescriptionReader(identity, send).definition(JSON.parse(text));
  return captureWorkflowDefinition(definition, { allowEmptySteps: true });
}
