/**
 * Messages that describe a workflow as data and call one of its functions in another process.
 *
 * The process that holds the project code describes a definition once. Functions, schemas and
 * inline tools become references; everything else is plain data. The other side calls a reference
 * with arguments and receives what the project code answered.
 *
 * Values travel as JSON strings, because a workflow context can be nested deeper than a transport
 * accepts for structured messages. A value arrives as a stored run would read it back, so a date is
 * a string. A value that JSON would empty, such as a map or a function, is refused.
 *
 * @module
 */
import { signalFields } from "#veryfront/utils/legacy-signal.ts";
import {
  ensureError,
  type ErrorCategory,
  INVALID_ARGUMENT,
  NOT_SUPPORTED,
  VeryfrontError,
} from "#veryfront/errors";
import { snapshotVeryfrontError } from "#veryfront/errors/types.ts";
import type { JsonSchema, ValidationIssue } from "#veryfront/extensions/schema/index.ts";
import {
  OutputSchemaValidationError,
  readSchemaValidationErrors,
  type SchemaValidationError,
  UncompilableOutputSchemaValidationError,
} from "#veryfront/schemas/validation-errors.ts";
import { MAX_PROJECT_WORK_JSON_BYTES } from "#veryfront/security/sandbox/worker-types.ts";
import { markWorkflowToolStepContext } from "#veryfront/tool/workflow-step-context.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { MAX_WORKFLOW_DEFINITION_DEPTH } from "../limits.ts";
import type { WorkflowDefinition, WorkflowNodeConfig } from "../types.ts";

export const WORKFLOW_CALL_PROTOCOL_VERSION = 1;

/** Room for what a work request adds around a message. */
const WORK_ENVELOPE_BYTES = 64 * 1024;

/** Largest JSON string one message carries, so that it fits in a request to a project worker. */
export const MAX_WORKFLOW_CALL_JSON_BYTES = MAX_PROJECT_WORK_JSON_BYTES - WORK_ENVELOPE_BYTES;

/** Longest reference. The deepest definition that can be captured stays below it. */
export const MAX_WORKFLOW_REFERENCE_CODE_UNITS = 4_096;

const MAX_ERROR_TEXT_CODE_UNITS = 65_536;
const MAX_ERROR_DATA_CODE_UNITS = 262_144;
const MAX_ERROR_CAUSES = 4;

/** What each argument of a call is, by the kind of function. */
export const WORKFLOW_CALL_ARGUMENTS = {
  /** `skip`, `condition`, `items`, `payload`, `runIds`, a step's `input`, a workflow's `output`. */
  context: ["context"],
  /** `while`, a loop's `steps`, `onMaxIterations` and `onComplete`. */
  loop: ["context", "value"],
  /** A workflow's `steps`. */
  builder: ["builder"],
  /** A node's `output` and every schema. */
  value: ["value"],
  /** A workflow's `onComplete`. */
  completion: ["value", "context"],
  /** A workflow's `onError`. */
  failure: ["error", "context"],
  /** `retryIf`. */
  retry: ["error"],
  /** An inline tool. */
  tool: ["value", "toolContext"],
} as const;

export type WorkflowCallKind = keyof typeof WORKFLOW_CALL_ARGUMENTS;
type ArgumentRole = typeof WORKFLOW_CALL_ARGUMENTS[WorkflowCallKind][number];

export interface FunctionReference {
  kind: "function";
  ref: string;
  call: WorkflowCallKind;
}

export interface SchemaReference {
  kind: "schema";
  ref: string;
  /** Whether the schema accepts an absent value. */
  optional: boolean;
  /** What the schema returns, with its identity. Absent when it has no JSON Schema form. */
  document?: JsonSchema;
  sha256?: string;
  /** What the schema accepts. */
  inputDocument?: JsonSchema;
}

export interface ToolReference {
  kind: "tool";
  ref: string;
  id: string;
  description?: string;
}

/** A field that holds plain data or a function that computes it. */
export type DataOrFunction = FunctionReference | { kind: "data"; value: unknown };

export interface RetrySkeleton {
  maxAttempts?: number;
  initialDelay?: number;
  maxDelay?: number;
  backoff?: string;
  retryIf?: FunctionReference;
}

/** Node settings without project code. */
export const PLAIN_NODE_SETTINGS: readonly string[] = [
  "description",
  "checkpoint",
  "timeout",
  "strategy",
  "waitType",
  "message",
  "approvers",
  "eventName",
  "_waitKind",
  "concurrency",
  "maxIterations",
  "iterationTimeout",
  "delay",
];

/** A node configuration as data. Which fields it has depends on `type`. */
export interface NodeConfigSkeleton {
  type: WorkflowNodeConfig["type"];
  /** Settings without project code, such as `timeout`, `message` or `maxIterations`. */
  settings: Record<string, unknown>;
  retry?: RetrySkeleton;
  /** Fields that hold a function, or data where a function is allowed. */
  fields: Record<string, DataOrFunction>;
  /** Nested step lists: `nodes`, `then`, `else` and a loop's static `steps`. */
  lists: Record<string, NodeSkeleton[]>;
  /** A registered tool by its id, or an inline one. */
  tool?: string | ToolReference;
  /** A registered agent by its id. */
  agent?: string;
  responseSchema?: SchemaReference;
  /** What the reply of a step's agent must match. */
  outputSchema?: SchemaReference;
  /** A nested workflow, or the id of one. */
  workflow?: string | DefinitionSkeleton;
  processor?: { kind: "node"; node: NodeSkeleton } | {
    kind: "workflow";
    workflow: DefinitionSkeleton;
  };
}

export interface NodeSkeleton {
  id: string;
  dependsOn?: string[];
  config: NodeConfigSkeleton;
}

export interface DefinitionSkeleton {
  id: string;
  description?: string;
  version?: string;
  timeout?: string | number;
  introspect?: boolean;
  integrationRequirements?: WorkflowDefinition["integrationRequirements"];
  retry?: RetrySkeleton;
  inputSchema?: SchemaReference;
  outputSchema?: SchemaReference;
  output?: FunctionReference;
  onComplete?: FunctionReference;
  onError?: FunctionReference;
  steps: FunctionReference | NodeSkeleton[];
}

/** A described definition or step list: its JSON and the sha256 of exactly that text. */
export interface WorkflowSkeletonMessage {
  version: typeof WORKFLOW_CALL_PROTOCOL_VERSION;
  skeleton: string;
  sha256: string;
}

/**
 * A step list that a builder function returned.
 *
 * References in it exist only in the process that built it. The recipe finds the list there. A
 * process that no longer has it builds it again and checks that the description is the same. Values
 * the builder creates for itself, such as a random id, are then new, as after a resumed run.
 */
export interface StepListRecipe {
  /** The `buildId` of the call that built the list. */
  buildId: string;
  ref: string;
  within?: StepListRecipe;
  args: string;
  sha256: string;
}

export interface WorkflowCallRequest {
  version: typeof WORKFLOW_CALL_PROTOCOL_VERSION;
  /** The described definition the reference belongs to. */
  definitionSha256: string;
  ref: string;
  /**
   * Names the list that a call to a steps function builds. Use a new one for each call, so two runs
   * with the same input do not share the functions of one list.
   */
  buildId?: string;
  /** The step list that holds the reference, when a builder returned it. */
  within?: StepListRecipe;
  /** Made with {@link encodeCallArguments}. */
  args: string;
}

export interface ProjectErrorMessage {
  name: string;
  message: string;
  stack?: string;
  /** Other own fields of the error, such as `status`, which a `retryIf` can read. */
  fields?: Record<string, unknown>;
  cause?: ProjectErrorMessage;
  /** A cause that is not an error, such as a text. */
  causeValue?: unknown;
  /** Set for an error of the framework's error registry. */
  registered?: {
    slug: string;
    category: ErrorCategory;
    status: number;
    title: string;
    suggestion?: string;
    exitCode?: number;
    detail?: string;
    instance?: string;
    context?: unknown;
  };
  /** Set for a failed output schema. */
  outputErrors?: SchemaValidationError[];
  /** Preserve a fail-closed schema compilation failure across the worker boundary. */
  outputSchemaUncompilable?: true;
}

/** Top-level context keys that a function changed. Apply them to the caller's context object. */
export interface ContextWrites {
  set: Array<[key: string, value: unknown]>;
  delete: string[];
}

/**
 * What a call answered.
 *
 * `returned` and `threw` are answers of the project code. `unanswered` is not: the request did not
 * fit, or the result cannot be sent. Never treat it as the function's decision.
 */
export type WorkflowCallReply =
  | {
    status: "returned";
    /** JSON of the returned value. Absent for `undefined`. */
    value?: string;
    /** Identity of a returned step list, for a later {@link StepListRecipe}. */
    stepListSha256?: string;
    /** JSON of {@link ContextWrites}. */
    contextWrites?: string;
  }
  | { status: "threw"; error: ProjectErrorMessage; contextWrites?: string }
  | { status: "unanswered"; error: ProjectErrorMessage };

/** The value of a call to a schema. */
export type SchemaAnswer =
  | { success: true; data?: unknown }
  | { success: false; issues: ValidationIssue[]; message?: string };

function isEmptiedByJson(value: unknown): boolean {
  return typeof value === "function" || typeof value === "symbol" ||
    (typeof value === "number" && !Number.isFinite(value)) ||
    value instanceof Map || value instanceof Set || value instanceof Promise ||
    value instanceof Error || value instanceof RegExp ||
    value instanceof ArrayBuffer || ArrayBuffer.isView(value) || isOpaque(value);
}

/** An instance without a field that JSON can see, such as a `Blob`, a stream or a `WeakMap`. */
function isOpaque(value: unknown): boolean {
  if (!isRecord(value) || Object.keys(value).length > 0) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  // A plain object, also one of another realm, may be empty.
  return prototype !== null && Object.getPrototypeOf(prototype) !== null;
}

function messageValue(_key: string, value: unknown): unknown {
  if (isEmptiedByJson(value)) throw new TypeError(`JSON cannot hold a ${typeof value} here`);
  return value;
}

function isCapturedTenant(value: unknown): boolean {
  return isRecord(value) && typeof value.token === "string" &&
    typeof value.projectSlug === "string" && typeof value.productionMode === "boolean";
}

/**
 * Leave out the tenant of a run at any depth: a loop passes on the whole contexts of its
 * iterations. Project data may use the same name, so only the framework's own value is dropped.
 */
function argumentValue(key: string, value: unknown): unknown {
  return key === "_tenant" && isCapturedTenant(value) ? undefined : messageValue(key, value);
}

/** Serialize a value for a message, or `undefined` for a value JSON leaves out. */
export function toCallJson(
  value: unknown,
  label: string,
  replacer = messageValue,
): string | undefined {
  let text: string | undefined;
  try {
    text = JSON.stringify(value, replacer);
  } catch (cause) {
    throw NOT_SUPPORTED.create({ detail: `${label} cannot be sent as JSON`, cause });
  }
  if (text !== undefined) assertCallJsonSize(text, label);
  return text;
}

export function assertCallJsonSize(text: string, label: string): void {
  if (
    text.length > MAX_WORKFLOW_CALL_JSON_BYTES ||
    new TextEncoder().encode(text).byteLength > MAX_WORKFLOW_CALL_JSON_BYTES
  ) {
    throw INVALID_ARGUMENT.create({
      detail: `${label} exceeds ${MAX_WORKFLOW_CALL_JSON_BYTES} bytes`,
    });
  }
}

/** Check the whole request: a chain of recipes carries its arguments again at each level. */
export function assertCallRequestSize(request: WorkflowCallRequest): void {
  let depth = 0;
  for (let recipe = request.within; recipe; recipe = recipe.within) {
    if (++depth > MAX_WORKFLOW_DEFINITION_DEPTH) {
      throw INVALID_ARGUMENT.create({ detail: "Step lists are nested too deeply" });
    }
  }
  assertCallJsonSize(JSON.stringify(request), "A workflow call");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutTenant(context: unknown): Record<string, unknown> {
  const shared = { ...context as Record<string, unknown> };
  delete shared._tenant;
  return shared;
}

function refuseBlobStorage(holder: Record<string, unknown>): void {
  if (holder.blobStorage !== undefined) {
    throw NOT_SUPPORTED.create({
      detail: "Blob storage is not available to workflow code in another process",
    });
  }
}

const TOOL_CONTEXT_FIELDS = [
  "agentId",
  "projectId",
  "projectSlug",
  "productionMode",
  "releaseId",
  "branch",
  "environmentName",
] as const;

function encodeArgument(role: ArgumentRole, value: unknown): unknown {
  switch (role) {
    case "value":
      return value;
    case "context":
      return withoutTenant(value);
    case "error":
      return encodeProjectError(value);
    case "builder": {
      const builder = value as Record<string, unknown>;
      refuseBlobStorage(builder);
      const context = withoutTenant(builder.context);
      return {
        // A run passes one object as both, and a builder may rely on that.
        ...(builder.input === context.input ? { sharesInput: true } : { input: builder.input }),
        context,
        // Only the steps function of a run receives a blob resolver, not that of a nested workflow.
        blob: "blob" in builder,
      };
    }
    case "toolContext": {
      const context = (value ?? {}) as Record<string, unknown>;
      refuseBlobStorage(context);
      return Object.fromEntries(TOOL_CONTEXT_FIELDS.map((field) => [field, context[field]]));
    }
  }
}

/** Serialize the arguments of a call. Request-only tenant fields and credentials stay behind. */
export function encodeCallArguments(call: WorkflowCallKind, args: readonly unknown[]): string {
  const encoded = WORKFLOW_CALL_ARGUMENTS[call].map((role, index) => {
    const value = args[index];
    // An empty entry keeps an absent argument apart from null.
    return value === undefined ? [] : [encodeArgument(role, value)];
  });
  return toCallJson(encoded, "Arguments of a workflow function", argumentValue)!;
}

const unavailableBlob = () =>
  Promise.reject(NOT_SUPPORTED.create({
    detail: "Blob storage is not available to workflow code in another process",
  }));

function decodeBuilder(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.context)) throw malformedMessage();
  const { context } = value;
  const input = value.sharesInput === true ? value.context.input : value.input;
  if (value.blob !== true) return { input, context };
  return {
    input,
    context,
    blobStorage: undefined,
    blob: {
      getText: unavailableBlob,
      getBytes: unavailableBlob,
      getStream: unavailableBlob,
      stat: unavailableBlob,
      delete: unavailableBlob,
    },
  };
}

function decodeToolContext(value: unknown, signal?: AbortSignal): ToolExecutionContext {
  if (!isRecord(value)) throw malformedMessage();
  // An own `authToken` says that this call has no credential, so nothing falls back to another one.
  return markWorkflowToolStepContext({ ...value, authToken: undefined, ...signalFields(signal) });
}

function malformedMessage(): Error {
  return INVALID_ARGUMENT.create({ detail: "A workflow call message is malformed" });
}

export interface DecodedCallArguments {
  args: unknown[];
  /** The workflow context among the arguments, whose changes are reported back. */
  context?: Record<string, unknown>;
}

/** Read arguments made with {@link encodeCallArguments}, for the function to receive. */
export function decodeCallArguments(
  call: WorkflowCallKind,
  text: string,
  signal?: AbortSignal,
): DecodedCallArguments {
  assertCallJsonSize(text, "Arguments of a workflow function");
  const roles = WORKFLOW_CALL_ARGUMENTS[call];
  let entries: unknown;
  try {
    entries = JSON.parse(text);
  } catch {
    throw malformedMessage();
  }
  if (!Array.isArray(entries) || entries.length !== roles.length) throw malformedMessage();

  let context: Record<string, unknown> | undefined;
  const args = roles.map((role, index) => {
    const entry: unknown = entries[index];
    if (!Array.isArray(entry) || entry.length > 1) throw malformedMessage();
    if (entry.length === 0) return undefined;
    const value: unknown = entry[0];
    switch (role) {
      case "value":
        return value;
      case "error":
        return decodeProjectError(value as ProjectErrorMessage);
      case "toolContext":
        return decodeToolContext(value, signal);
      case "builder": {
        const builder = decodeBuilder(value);
        context = builder.context as Record<string, unknown>;
        return builder;
      }
      case "context":
        if (!isRecord(value)) throw malformedMessage();
        context = value;
        return value;
    }
  });
  return { args, ...(context ? { context } : {}) };
}

/** The JSON form of a value on an error, when it fits. The rest of the error is sent without it. */
function sendable(value: unknown, limit: number): string | undefined {
  try {
    const text = JSON.stringify(value, messageValue);
    return text !== undefined && text.length <= limit ? text : undefined;
  } catch {
    return undefined;
  }
}

const ERROR_TEXT_FIELDS = new Set(["name", "message", "stack", "cause", "__proto__"]);

/** Own data fields that a JSON message can hold, as many as fit. */
function errorFields(error: Error): Record<string, unknown> | undefined {
  const fields: Record<string, unknown> = {};
  let budget = MAX_ERROR_DATA_CODE_UNITS;
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(error))) {
    if (!descriptor.enumerable || ERROR_TEXT_FIELDS.has(key)) continue;
    const text = sendable(descriptor.value, budget - key.length);
    if (text === undefined) continue;
    budget -= key.length + text.length;
    fields[key] = JSON.parse(text);
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

/**
 * Describe an error so that retry rules and recorded error codes work on the other side. Its class
 * is lost, except for the framework's own errors.
 */
export function encodeProjectError(thrown: unknown): ProjectErrorMessage {
  try {
    return encodeError(thrown, MAX_ERROR_CAUSES);
  } catch {
    // Reading the error runs project code when it defines getters.
    return { name: "Error", message: "The project threw an error that cannot be read" };
  }
}

function encodeCause(
  cause: unknown,
  causes: number,
): Pick<ProjectErrorMessage, "cause" | "causeValue"> {
  if (cause instanceof Error) {
    return causes > 0 ? { cause: encodeError(cause, causes - 1) } : {};
  }
  const text = sendable(cause, MAX_ERROR_DATA_CODE_UNITS);
  return text === undefined ? {} : { causeValue: JSON.parse(text) };
}

function encodeError(thrown: unknown, causes: number): ProjectErrorMessage {
  const error = ensureError(thrown);
  const message: ProjectErrorMessage = {
    name: String(error.name).slice(0, MAX_ERROR_TEXT_CODE_UNITS),
    message: String(error.message).slice(0, MAX_ERROR_TEXT_CODE_UNITS),
    ...(typeof error.stack === "string"
      ? { stack: error.stack.slice(0, MAX_ERROR_TEXT_CODE_UNITS) }
      : {}),
  };
  if (error instanceof OutputSchemaValidationError) {
    return {
      ...message,
      ...encodeCause(error.cause, causes),
      outputErrors: error.detail.errors,
      ...(error instanceof UncompilableOutputSchemaValidationError
        ? { outputSchemaUncompilable: true }
        : {}),
    };
  }
  const registered = snapshotVeryfrontError(error);
  if (!registered) {
    return {
      ...message,
      fields: errorFields(error),
      ...encodeCause(error.cause, causes),
    };
  }
  const { slug, category, status, title, suggestion, exitCode, detail, instance } = registered;
  const context = sendable(registered.context, MAX_ERROR_DATA_CODE_UNITS);
  return {
    ...message,
    ...encodeCause(registered.cause, causes),
    registered: {
      slug,
      category,
      status,
      title,
      suggestion,
      exitCode,
      detail,
      instance,
      context: context === undefined ? undefined : JSON.parse(context),
    },
  };
}

function restoreError(message: ProjectErrorMessage): Error {
  const error = createError(message);
  if (message.stack !== undefined) error.stack = message.stack;
  return error;
}

function createError(message: ProjectErrorMessage): Error {
  const cause = message.cause ? restoreError(message.cause) : message.causeValue;
  if (message.registered) {
    return new VeryfrontError(message.message, { ...message.registered, cause });
  }
  const outputErrors = readSchemaValidationErrors(message.outputErrors);
  if (outputErrors) {
    if (message.outputSchemaUncompilable === true) {
      return new UncompilableOutputSchemaValidationError(message.message, { cause });
    }
    return new OutputSchemaValidationError(message.message, outputErrors);
  }
  const error = new Error(message.message, cause === undefined ? undefined : { cause });
  error.name = message.name;
  for (const [key, value] of Object.entries(message.fields ?? {})) {
    if (!ERROR_TEXT_FIELDS.has(key)) Reflect.set(error, key, value);
  }
  return error;
}

function isProjectErrorMessage(value: unknown): value is ProjectErrorMessage {
  const isText = (item: unknown) => typeof item === "string";
  const isOptionalText = (item: unknown) => item === undefined || isText(item);
  if (!isRecord(value) || !isText(value.name) || !isText(value.message)) return false;
  const { stack, fields, cause, registered } = value;
  if (!isOptionalText(stack) || (fields !== undefined && !isRecord(fields))) return false;
  if (cause !== undefined && !isProjectErrorMessage(cause)) return false;
  if (registered === undefined) return true;
  return isRecord(registered) && isText(registered.slug) && isText(registered.category) &&
    isText(registered.title) && Number.isInteger(registered.status) &&
    (registered.exitCode === undefined || Number.isInteger(registered.exitCode)) &&
    isOptionalText(registered.suggestion) && isOptionalText(registered.detail) &&
    isOptionalText(registered.instance);
}

/** Rebuild an error from {@link encodeProjectError}. */
export function decodeProjectError(message: ProjectErrorMessage): Error {
  if (!isProjectErrorMessage(message)) throw malformedMessage();
  return restoreError(message);
}
