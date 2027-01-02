import { normalizeToolDisplay } from "./display.ts";
import { snapshotSensitiveArguments } from "./sensitive-arguments.ts";
import {
  askToolCallApproval,
  type NamedToolApprovalPolicy,
  ownToolTitle,
  type ResolvedToolApproval,
  resolveToolApproval,
  snapshotToolApproval,
  snapshotToolApprovalArguments,
  throwIfRunCancelled,
  type ToolApproval,
  type ToolApprovalFunction,
  type ToolApprovalPolicy,
  type ToolApprovalRefusal,
  withToolApprovalRefusal,
  withToolApprovalRefusalOutput,
} from "./approval.ts";
import {
  confirmRunningToolStart,
  isConfirmingExecute,
  markConfirmingExecute,
} from "./approval-start-gate.ts";
import type { Tool, ToolConfig, ToolDiscoveryMetadata, ToolExecutionContext } from "./types.ts";
import { readToolDiscoveryMetadata } from "./discovery-metadata.ts";
import { snapshotActsForPerson } from "./acts-for-person.ts";
import type { JsonSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import { zodToJsonSchema } from "./schema/zod-json-schema.ts";
import { agentLogger } from "#veryfront/utils";
import { createError, getErrorMessage, INVALID_ARGUMENT, toError } from "#veryfront/errors";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { slicePrivateArray } from "#veryfront/security/private-array.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import {
  isContractSchema,
  isInferredJsonSchemaObject,
  snapshotJsonSchemaObject,
} from "#veryfront/schemas/schema-input.ts";
import {
  canIdentifyProxyWithoutHooks,
  isProxyWithoutHooks,
} from "#veryfront/platform/compat/error-introspection.ts";

const apply = Reflect.apply;
const arrayIsArray = Array.isArray;
const objectCreate = Object.create;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectHasOwnProperty = Object.prototype.hasOwnProperty;
const ownKeys = Reflect.ownKeys;
const structuredCloneValue = globalThis.structuredClone;
const objectDefineProperty = Object.defineProperty;
const objectFreeze = Object.freeze;
const sealedPlatformDependencies = createPrivateWeakStore<object, true>();
/** @internal The contract an execute that parses its own input runs under. */
export interface SelfParsingExecuteContract {
  /** The schema the execute parses its input with. */
  readonly inputSchema: unknown;
  /** The approval the execute asks for before it runs, if it is gated. */
  readonly approval: ToolApprovalPolicy | undefined;
  /**
   * Parses input as the execute does, failing as it does. A caller that must validate before the execute runs parses
   * with it and hands the result over with {@link provideParsedToolInput}, so the schema runs once.
   */
  readonly parse?: (input: unknown) => unknown;
  /**
   * Runs the tool's approval function for one call, when it has one, as the execute would. A caller that must ask
   * before the execute runs decides with it and hands the decision over with {@link provideParsedToolInput}, so the
   * function runs once and its approvers are the ones asked.
   */
  readonly resolveApproval?: (
    toolName: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext | undefined,
  ) => Promise<ResolvedToolApproval>;
  /** The tool's approval function as declared, when it has one. Its answer is not checked. */
  readonly decideApproval?: ToolApprovalFunction;
}

/** What a caller already worked out for one call: the parsed input, and the approval function's decision. */
interface HandedToolCall {
  readonly input: unknown;
  readonly parsed: unknown;
  readonly resolved?: ResolvedToolApproval;
  used: boolean;
}

/** Calls a caller already parsed and decided, for the next call on one receiver; used once. */
const handedCalls = createPrivateWeakStore<Tool, HandedToolCall>();

/**
 * @internal Hand a self-parsing `tool()` execute what a caller worked out for its next call on `receiver` with this
 * same `input` object: the result of its own parser, and its approval function's decision when it has one. The
 * execute uses them instead of parsing and deciding again, so a stateful transform or function runs once.
 */
export function provideParsedToolInput(
  receiver: Tool,
  input: unknown,
  parsed: unknown,
  resolved?: ResolvedToolApproval,
): void {
  handedCalls.set(receiver, { input, parsed, ...(resolved ? { resolved } : {}), used: false });
}

/** What a caller handed over for exactly this call, consumed; undefined when there is none. */
function takeHandedToolCall(receiver: unknown, input: unknown): HandedToolCall | undefined {
  if (typeof receiver !== "object" || receiver === null) return undefined;
  const handed = handedCalls.get(receiver as Tool);
  if (!handed || handed.used || handed.input !== input) return undefined;
  handed.used = true;
  return handed;
}

/** Executes that parse their own input; module-private, so project code cannot mark one. */
const selfParsingExecutes = createPrivateWeakStore<object, SelfParsingExecuteContract>();

/**
 * @internal Record that `execute` parses its own input with `inputSchema`, gated by `approval`. Such an execute also
 * confirms the start of its calls.
 */
export function markSelfParsingExecute<T extends object>(
  execute: T,
  contract: SelfParsingExecuteContract,
): T {
  selfParsingExecutes.set(execute, objectFreeze({ ...contract }));
  return markConfirmingExecute(execute);
}

/**
 * @internal The contract of an execute that parses its own input, or undefined for any other. A
 * caller that parsed the input with the same schema hands it the input as called, since parsing a
 * parsed value again can reject it or change it; one with another schema hands it its own result.
 */
export function readSelfParsingExecute(execute: unknown): SelfParsingExecuteContract | undefined {
  if (typeof execute !== "function" && (typeof execute !== "object" || execute === null)) {
    return undefined;
  }
  return selfParsingExecutes.get(execute as object);
}

/** @internal Retain immutable wrapper identity and dependency requests across host copies. */
export function sealToolPlatformDependencies<T extends Tool>(createdTool: T): T {
  if (sealedPlatformDependencies.get(createdTool)) return createdTool;
  const dependencies = createdTool.delegatedPlatformTools;
  // A copy made outside `tool()` is checked here too, so every registered tool holds a valid list.
  const actsForPerson = snapshotActsForPerson(createdTool.actsForPerson, createdTool.id);
  const sensitiveArguments = snapshotSensitiveArguments(
    createdTool.sensitiveArguments,
    createdTool.id,
    createdTool.inputSchemaJson,
  );
  objectDefineProperty(createdTool, "id", {
    value: createdTool.id,
    enumerable: true,
    writable: false,
    configurable: false,
  });
  objectDefineProperty(createdTool, "delegatedPlatformTools", {
    value: dependencies === undefined ? undefined : objectFreeze(slicePrivateArray(dependencies)),
    enumerable: dependencies !== undefined,
    writable: false,
    configurable: false,
  });
  objectDefineProperty(createdTool, "actsForPerson", {
    value: actsForPerson,
    enumerable: actsForPerson !== undefined,
    writable: false,
    configurable: false,
  });
  objectDefineProperty(createdTool, "sensitiveArguments", {
    value: sensitiveArguments,
    enumerable: sensitiveArguments !== undefined,
    writable: false,
    configurable: false,
  });
  sealedPlatformDependencies.set(createdTool, true);
  return createdTool;
}

function hasOwn(object: PropertyDescriptor, key: PropertyKey): boolean {
  return apply(objectHasOwnProperty, object, [key]) as boolean;
}

interface SchemaWithParse {
  parse: (input: unknown) => unknown;
}

function hasSchemaParse(schema: unknown): schema is SchemaWithParse {
  return typeof (schema as { parse?: unknown } | null | undefined)?.parse === "function";
}

function captureSchemaParser(
  schema: unknown,
): ((input: unknown) => unknown) | undefined {
  if (!hasSchemaParse(schema)) return undefined;
  const parse = schema.parse;
  return (input) => Reflect.apply(parse, schema, [input]);
}

function permissiveFallback(logPrefix: string, toolId: string, detail: string): JsonSchema {
  agentLogger.info(`[${logPrefix}] ${detail} for "${toolId}"`);
  return { type: "object", properties: {}, additionalProperties: true };
}

function schemaError(toolId: string, message: string): never {
  throw toError(createError({ type: "agent", message: `Tool "${toolId}" ${message}` }));
}

function tryConvert(
  convertSchema: () => JsonSchema,
  toolId: string,
  logPrefix: string,
  permissive: boolean,
  failureLabel: string,
): JsonSchema {
  try {
    return convertSchema();
  } catch (error) {
    if (permissive) return permissiveFallback(logPrefix, toolId, "Using permissive schema");
    schemaError(toolId, `${failureLabel}: ${getErrorMessage(error)}`);
  }
}

function logSchemaResult(logPrefix: string, toolId: string, method: string, schema: JsonSchema) {
  agentLogger.debug(
    `[${logPrefix}] ${method} schema for "${toolId}": ${
      Object.keys(schema.properties || {}).length
    } properties`,
  );
}

function convertSchemaToJson(
  schema: unknown,
  toolId: string,
  logPrefix: string,
  permissive = false,
): JsonSchema {
  // Contract Schema<T> values route through the SchemaValidator contract.
  if (isContractSchema(schema)) {
    const result = tryConvert(
      () => zodToJsonSchema(schema),
      toolId,
      logPrefix,
      permissive,
      "input schema conversion failed",
    );
    logSchemaResult(logPrefix, toolId, "Pre-converted", result);
    return result;
  }

  const jsonSchema = snapshotJsonSchemaObject(schema);
  if (jsonSchema && isInferredJsonSchemaObject(jsonSchema)) {
    logSchemaResult(logPrefix, toolId, "Raw JSON", jsonSchema);
    return jsonSchema;
  }

  if (permissive) return permissiveFallback(logPrefix, toolId, "Using fully dynamic schema");

  schemaError(
    toolId,
    "input schema is not a valid Veryfront schema. Use defineSchema() or set allowUnknownSchema to true.",
  );
}

function snapshotMcpConfig(
  value: ToolConfig["mcp"] | undefined,
  toolId: string,
): ToolConfig["mcp"] | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) {
    schemaError(toolId, "MCP configuration must be a bounded JSON object");
  }
  let inspectedValue: object = value;
  if (canIdentifyProxyWithoutHooks) {
    if (isProxyWithoutHooks(value)) {
      schemaError(toolId, "MCP configuration must contain only data properties");
    }
  } else {
    if (typeof structuredCloneValue !== "function") {
      schemaError(toolId, "MCP configuration must contain only data properties");
    }
    // Local MCP metadata crosses the same edge-runtime trust boundary as
    // provider-bound JSON: hosts without no-hook Proxy detection use the
    // captured structured clone primitive to reject Proxies before reflection
    // and then validate the owned clone.
    try {
      // Clone an owned wrapper: Deno 2.9 probes top-level WebIDL brands before
      // serialization, which would run a candidate Proxy's descriptor trap.
      // Nested values reach the native serializer and Proxies reject hook-free.
      inspectedValue = (apply(structuredCloneValue, globalThis, [[value]]) as [object])[0];
    } catch {
      schemaError(toolId, "MCP configuration must contain only data properties");
    }
  }
  if (arrayIsArray(inspectedValue)) {
    schemaError(toolId, "MCP configuration must be a bounded JSON object");
  }

  const canonicalInput = objectCreate(null) as Record<string, unknown>;
  let keys: PropertyKey[];
  try {
    keys = ownKeys(inspectedValue);
  } catch {
    schemaError(toolId, "MCP configuration must be a bounded JSON object");
  }
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    if (typeof key !== "string") {
      schemaError(toolId, "MCP configuration must be a bounded JSON object");
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = objectGetOwnPropertyDescriptor(inspectedValue, key);
    } catch {
      schemaError(toolId, "MCP configuration must contain only data properties");
    }
    if (!descriptor || !hasOwn(descriptor, "value")) {
      schemaError(toolId, "MCP configuration must contain only data properties");
    }
    if (descriptor.enumerable && descriptor.value !== undefined) {
      // A null prototype makes assignment safe even for `__proto__` and other
      // special names without consulting inherited setters.
      canonicalInput[key] = descriptor.value;
    }
  }

  const snapshot = snapshotBoundedJsonValue(canonicalInput);
  if (
    !snapshot.success ||
    typeof snapshot.value !== "object" ||
    snapshot.value === null ||
    arrayIsArray(snapshot.value)
  ) {
    schemaError(toolId, "MCP configuration must be a bounded JSON object");
  }
  return snapshot.value as ToolConfig["mcp"];
}

let toolIdCounter = 0;

function generateToolId(): string {
  return `tool_${Date.now()}_${toolIdCounter++}`;
}

function markGeneratedToolId<TInput, TOutput>(tool: Tool<TInput, TOutput>): Tool<TInput, TOutput> {
  return {
    ...tool,
    __veryfrontGeneratedId: tool.id,
  };
}

function snapshotToolEnv(env: ToolConfig["env"], id: string): ToolConfig["env"] {
  if (env === undefined) return undefined;
  if (!Array.isArray(env)) schemaError(id, "env must be an array");
  return Object.freeze(env.map((entry) => {
    const { name, required, secret } = entry ?? {};
    if (
      typeof name !== "string" || !/^[A-Za-z_]\w*$/.test(name) ||
      typeof required !== "boolean" || typeof secret !== "boolean" ||
      Object.keys(entry).some((key) => key !== "name" && key !== "required" && key !== "secret")
    ) {
      schemaError(id, "env entries must contain only a variable name, required and secret flags");
    }
    return Object.freeze({ name, required, secret });
  }));
}

/** Create a typed tool definition. A tool declared with `approval` may return a refusal instead. */
export function tool<TInput = unknown, TOutput = unknown>(
  config: ToolConfig<TInput, TOutput> & { approval: NamedToolApprovalPolicy },
): Tool<TInput, TOutput | ToolApprovalRefusal>;
export function tool<TInput = unknown, TOutput = unknown>(
  config: ToolConfig<TInput, TOutput> & { approval?: undefined },
): Tool<TInput, TOutput>;
/** A config that may carry `approval` (one typed as `ToolConfig`, say) may return a refusal too. */
export function tool<TInput = unknown, TOutput = unknown>(
  config: ToolConfig<TInput, TOutput>,
): Tool<TInput, TOutput | ToolApprovalRefusal>;
export function tool<TInput = unknown, TOutput = unknown>(
  config: ToolConfig<TInput, TOutput>,
): Tool<TInput, TOutput | ToolApprovalRefusal> {
  const explicitId = typeof config.id === "string" && config.id.length > 0 ? config.id : undefined;
  const id = explicitId ?? generateToolId();
  const inputSchema = config.inputSchema;
  const outputSchema = config.outputSchema;
  const parseInput = captureSchemaParser(inputSchema);
  const execute = config.execute;
  const leavesStart = isConfirmingExecute(execute);
  if (typeof execute !== "function") {
    schemaError(id, "execute must be a function");
  }

  const inputSchemaJson = convertSchemaToJson(
    inputSchema,
    id,
    "TOOL",
    config.allowUnknownSchema ?? false,
  );
  const outputSchemaJson = outputSchema
    ? convertSchemaToJson(
      outputSchema,
      id,
      "TOOL_OUTPUT",
      config.allowUnknownSchema ?? false,
    )
    : undefined;
  const delegatedPlatformTools = config.delegatedPlatformTools
    ? [...config.delegatedPlatformTools]
    : undefined;
  const delegatedIntegrationTools = config.delegatedIntegrationTools
    ? [...config.delegatedIntegrationTools]
    : undefined;
  const env = snapshotToolEnv(config.env, id);
  const actsForPerson = snapshotActsForPerson(config.actsForPerson, id);
  const mcp = snapshotMcpConfig(config.mcp, id);
  const discovery = readToolDiscoveryMetadata(config);
  const display = normalizeToolDisplay(config.display);
  const { policy: approval, decide } = snapshotToolApproval(config.approval, id, inputSchemaJson);
  const sensitiveArguments = snapshotSensitiveArguments(
    config.sensitiveArguments,
    id,
    inputSchemaJson,
    approval?.summary,
  );
  const output = approval
    ? withToolApprovalRefusalOutput(outputSchema as Schema<TOutput> | undefined, outputSchemaJson)
    : {
      outputSchema: outputSchema as Schema<TOutput | ToolApprovalRefusal> | undefined,
      outputSchemaJson,
    };

  const parseToolInput = (value: unknown): TInput => {
    if (!parseInput) return value as TInput;
    try {
      return parseInput(value) as TInput;
    } catch (error) {
      throw toError(
        createError({
          type: "agent",
          message: `Tool "${id}" input validation failed: ${getErrorMessage(error)}`,
        }),
      );
    }
  };

  const createdTool: Tool<TInput, TOutput | ToolApprovalRefusal> = {
    id,
    type: "function" as const,
    description: config.description,
    ...(discovery ? { discovery } : {}),
    ...(display ? { display } : {}),
    ...(env ? { env } : {}),
    ...(delegatedIntegrationTools ? { delegatedIntegrationTools } : {}),
    ...(delegatedPlatformTools ? { delegatedPlatformTools } : {}),
    ...(actsForPerson ? { actsForPerson } : {}),
    ...(approval ? { approval } : {}),
    ...(sensitiveArguments ? { sensitiveArguments } : {}),
    inputSchema: inputSchema as Schema<TInput>,
    inputSchemaJson,
    outputSchema: output.outputSchema,
    outputSchemaJson: output.outputSchemaJson,
    // A method, not an arrow: discovery registers a copy of an id-less tool under its file's id,
    // and the call runs on that copy, so `this.id` is the name the checker should see.
    async execute(
      this: { id?: unknown } | undefined,
      input: TInput,
      context?: ToolExecutionContext,
    ) {
      const parse = parseToolInput;
      // A caller that validated this exact input with this parser (agent rules ask before the call) hands the result
      // over, so the schema runs once.
      const handed = takeHandedToolCall(this, input);
      if (!approval) {
        const parsed = handed ? handed.parsed as TInput : parse(input);
        // An agent or account rule may have had this call approved.
        const starting = leavesStart ? undefined : confirmRunningToolStart(id, false, context);
        if (starting) await starting;
        return await execute(parsed, context);
      }

      // One JSON snapshot of the arguments as called is what the checker approves, so a caller still
      // holding them cannot change them while the approval is pending. It is parsed once, before
      // asking, and that parse is what runs: a stateful transform cannot change the approved call.
      // A handed-over parse was made on such a snapshot already.
      const args = handed
        ? input as Record<string, unknown>
        : snapshotToolApprovalArguments(id, input);
      const validated = handed ? handed.parsed as TInput : parse(args);
      const toolName = typeof this?.id === "string" && this.id.length > 0 ? this.id : id;
      // A tool with an approval function decides per call whether to ask, and whom.
      const resolved = handed?.resolved ??
        (decide
          ? await resolveToolApproval(decide, toolName, id, args, context, inputSchemaJson)
          : { kind: "ask" as const, policy: approval });
      if (resolved.kind === "refuse") return resolved.refusal;
      if (resolved.kind === "ask") {
        // A host that already asked for this exact call (see host-tools.ts) marks the receiver, so
        // the call is not asked twice.
        const refusal = await askToolCallApproval(this, toolName, resolved.policy, args, context, {
          title: ownToolTitle(mcp),
          inputSchema: inputSchemaJson,
          sensitiveArguments,
        });
        if (refusal) return refusal;
      }
      throwIfRunCancelled(context);
      const starting = leavesStart
        ? undefined
        : confirmRunningToolStart(toolName, resolved.kind === "ask", context);
      if (starting) await starting;
      return await execute(validated, context);
    },
    mcp,
  };
  markSelfParsingExecute(createdTool.execute, {
    inputSchema,
    approval,
    parse: parseToolInput,
    ...(decide
      ? {
        resolveApproval: (
          toolName: string,
          args: Record<string, unknown>,
          context?: ToolExecutionContext,
        ) => resolveToolApproval(decide, toolName, id, args, context, inputSchemaJson),
        decideApproval: decide,
      }
      : {}),
  });

  return sealToolPlatformDependencies(explicitId ? createdTool : markGeneratedToolId(createdTool));
}

/** Configuration used by dynamic tool. */
export interface DynamicToolConfig {
  /** Platform dependency requests, never authorization by themselves. */
  delegatedPlatformTools?: readonly string[];
  /** Preview, not yet active: delegated capabilities this tool declares; grants nothing. */
  actsForPerson?: ToolConfig["actsForPerson"];
  id?: string;
  description: string;
  /** Catalog navigation hints for `veryfront__tool_search`, without execution authority. */
  discovery?: ToolDiscoveryMetadata;
  /** Public state labels for chat tool steps. */
  display?: ToolConfig["display"];
  inputSchema: unknown;
  inputSchemaJson?: JsonSchema;
  /** Declared result contract; metadata only, without local result validation. */
  outputSchemaJson?: JsonSchema;
  execute: (input: unknown, context?: ToolExecutionContext) => Promise<unknown> | unknown;
  toModelOutput?: (output: unknown) => unknown;
  mcp?: ToolConfig["mcp"];
  /**
   * Ask a person other than the run's starter before each call, as a `tool()` `approval` does: a
   * policy that names `approvers`, or a function that decides per call. The host supplies the
   * approval channel; without one the call fails. A refused call returns a `not_approved` result.
   */
  approval?: ToolApproval;
  /** Arguments whose values only the tool and a call's approvers read, as on `tool()`. */
  sensitiveArguments?: ToolConfig["sensitiveArguments"];
}

/** Create a dynamic tool definition. */
export function dynamicTool(config: DynamicToolConfig): Tool<unknown, unknown> {
  const explicitId = typeof config.id === "string" && config.id.length > 0 ? config.id : undefined;
  const id = explicitId ?? generateToolId();
  const inputSchema = config.inputSchema;
  const parseInput = captureSchemaParser(inputSchema);
  const execute = config.execute;
  const leavesStart = isConfirmingExecute(execute);
  const toModelOutput = config.toModelOutput;
  if (typeof execute !== "function") {
    schemaError(id, "execute must be a function");
  }
  if (toModelOutput !== undefined && typeof toModelOutput !== "function") {
    schemaError(id, "toModelOutput must be a function");
  }

  const inputSchemaJson = config.inputSchemaJson === undefined
    ? convertSchemaToJson(inputSchema, id, "DYNAMIC_TOOL", true)
    : snapshotJsonSchemaObject(config.inputSchemaJson);
  if (!inputSchemaJson) {
    schemaError(id, "inputSchemaJson must be a bounded JSON Schema object");
  }
  const outputSchemaJson = config.outputSchemaJson === undefined
    ? undefined
    : snapshotJsonSchemaObject(config.outputSchemaJson);
  if (config.outputSchemaJson !== undefined && !outputSchemaJson) {
    schemaError(id, "outputSchemaJson must be a bounded JSON Schema object");
  }
  const mcp = snapshotMcpConfig(config.mcp, id);
  const discovery = readToolDiscoveryMetadata(config);
  const display = normalizeToolDisplay(config.display);

  const delegatedPlatformTools = config.delegatedPlatformTools
    ? [...config.delegatedPlatformTools]
    : undefined;
  const actsForPerson = snapshotActsForPerson(config.actsForPerson, id);
  const { policy: approval, decide } = snapshotToolApproval(config.approval, id, inputSchemaJson);
  const sensitiveArguments = snapshotSensitiveArguments(
    config.sensitiveArguments,
    id,
    inputSchemaJson,
    approval?.summary,
  );
  const declaredOutputSchemaJson = approval
    ? withToolApprovalRefusal(outputSchemaJson)
    : outputSchemaJson;

  const parseDynamicInput = (value: unknown): unknown => {
    if (parseInput) return parseInput(value);
    if (value === undefined) return {};
    if (value === null || typeof value !== "object") {
      throw INVALID_ARGUMENT.create({ detail: "dynamicTool: input must be a non-null object" });
    }
    return value;
  };

  const resolveDynamicApproval = (
    toolName: string,
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ) =>
    decide
      ? resolveToolApproval(decide, toolName, id, args, context, inputSchemaJson)
      : Promise.resolve({ kind: "ask" as const, policy: approval! });

  /** Asks for one gated call: the refusal to return in its place, or whether its run was approved. */
  const approveDynamicCall = async (
    self: { id?: unknown } | undefined,
    toolName: string,
    args: Record<string, unknown>,
    handed: ReturnType<typeof takeHandedToolCall>,
    context?: ToolExecutionContext,
  ): Promise<{ refusal?: ToolApprovalRefusal; approved: boolean }> => {
    const resolved = handed?.resolved ?? await resolveDynamicApproval(toolName, args, context);
    if (resolved.kind === "refuse") return { refusal: resolved.refusal, approved: false };
    if (resolved.kind !== "ask") return { approved: false };
    const refusal = await askToolCallApproval(self, toolName, resolved.policy, args, context, {
      title: ownToolTitle(mcp),
      inputSchema: inputSchemaJson,
      sensitiveArguments,
    });
    return { refusal, approved: refusal === undefined };
  };

  const createdTool: Tool<unknown, unknown> = {
    id,
    type: "dynamic" as const,
    ...(delegatedPlatformTools ? { delegatedPlatformTools } : {}),
    ...(actsForPerson ? { actsForPerson } : {}),
    ...(approval ? { approval } : {}),
    ...(sensitiveArguments ? { sensitiveArguments } : {}),
    description: config.description,
    ...(discovery ? { discovery } : {}),
    ...(display ? { display } : {}),
    inputSchema: inputSchema as Schema<unknown>,
    inputSchemaJson,
    ...(declaredOutputSchemaJson ? { outputSchemaJson: declaredOutputSchemaJson } : {}),
    // A method, not an arrow, as in `tool()`: a copy registered under another name asks under it.
    async execute(
      this: { id?: unknown } | undefined,
      input: unknown,
      context?: ToolExecutionContext,
    ) {
      // A caller that already parsed this exact input (agent rules ask before the call) hands the
      // result and the approval function's decision over, so neither runs twice.
      const handed = takeHandedToolCall(this, input);
      if (!approval) {
        const parsed = handed ? handed.parsed : parseDynamicInput(input);
        const starting = leavesStart ? undefined : confirmRunningToolStart(id, false, context);
        if (starting) await starting;
        const result = await execute(parsed, context);
        return toModelOutput ? toModelOutput(result) : result;
      }
      // The checker approves one JSON snapshot of the arguments, and that snapshot is what runs.
      const snapshotInput = input === undefined ? {} : input;
      const args = handed
        ? input as Record<string, unknown>
        : snapshotToolApprovalArguments(id, snapshotInput);
      const validated = handed ? handed.parsed : parseDynamicInput(args);
      const toolName = typeof this?.id === "string" && this.id.length > 0 ? this.id : id;
      const { refusal, approved } = await approveDynamicCall(
        this,
        toolName,
        args,
        handed,
        context,
      );
      if (refusal) return refusal;
      throwIfRunCancelled(context);
      const starting = leavesStart
        ? undefined
        : confirmRunningToolStart(toolName, approved, context);
      if (starting) await starting;
      const result = await execute(validated, context);
      return toModelOutput ? toModelOutput(result) : result;
    },
    mcp,
  };
  markSelfParsingExecute(createdTool.execute, {
    inputSchema,
    approval,
    parse: parseDynamicInput,
    ...(decide
      ? {
        resolveApproval: (
          toolName: string,
          args: Record<string, unknown>,
          context?: ToolExecutionContext,
        ) => resolveToolApproval(decide, toolName, id, args, context, inputSchemaJson),
        decideApproval: decide,
      }
      : {}),
  });

  return sealToolPlatformDependencies(explicitId ? createdTool : markGeneratedToolId(createdTool));
}
