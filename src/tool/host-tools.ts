import {
  confirmRunningToolStart,
  isConfirmingExecute,
  markConfirmingExecute,
} from "./approval-start-gate.ts";
import { inheritFrameworkSkillLoader } from "#veryfront/skill/loader-provenance.ts";
import { dynamicTool, markSelfParsingExecute, readSelfParsingExecute, tool } from "./factory.ts";
import { createError, getErrorMessage, toError } from "#veryfront/errors";
import { agentLogger } from "#veryfront/utils";
import type { JsonSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import type {
  Tool,
  ToolConfig,
  ToolDiscoveryMetadata,
  ToolExecutionContext,
  ToolSet,
} from "./types.ts";
import { copyToolDiscoveryMetadata } from "./discovery-metadata.ts";
import { getRemoteToolProvenance, markRemoteToolProvenance } from "./remote-tool-provenance.ts";
import {
  hasTrustedHostToolProvenance,
  inheritTrustedHostToolProvenance,
} from "./host-tool-provenance.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import { inheritProviderObservedSkillBodies } from "./provider-observed-skill-bodies.ts";
import { snapshotJsonSchemaObject } from "#veryfront/schemas/schema-input.ts";
import {
  askToolCallApproval,
  combineToolApprovalPolicies,
  grantToolCallApproval,
  isPerCallToolApprovalPolicy,
  markSourceToolApproval,
  ownToolTitle,
  revokeToolCallApproval,
  snapshotToolApprovalArguments,
  snapshotToolApprovalPolicy,
  throwIfRunCancelled,
  type ToolApprovalPolicy,
  toolApprovalTitle,
  withToolApprovalRefusalOutput,
} from "./approval.ts";

const apply = Reflect.apply;
const arrayIsArray = Array.isArray;
const objectEntries = Object.entries;
const objectCreate = Object.create;
const objectDefineProperty = Object.defineProperty;
const objectGetOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectPrototype = Object.prototype;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;

type HostToolExecute = {
  bivarianceHack: (input: unknown, options?: ToolExecutionContext) => Promise<unknown> | unknown;
}["bivarianceHack"];

/** Definition for host tool. */
export type HostToolDefinition = {
  id?: string;
  type?: Tool["type"];
  /** Owning agent id retained for owner-aware hosted tool selection. */
  ownerAgentId?: string;
  /** Short selector accepted by the owning agent's `tools:` configuration. */
  shortName?: string;
  /** Source-owned canonical platform dependencies, separate from host authorization. */
  delegatedPlatformTools?: ToolConfig["delegatedPlatformTools"];
  /** Preview, not yet active: source-owned delegated capability declarations; grant nothing. */
  actsForPerson?: ToolConfig["actsForPerson"];
  /** Arguments whose values only the tool and a call's approvers read. */
  sensitiveArguments?: ToolConfig["sensitiveArguments"];
  title?: string;
  description?: string;
  display?: ToolConfig["display"];
  inputSchema?: unknown;
  inputSchemaJson?: JsonSchema;
  /** Declared result contract; disclosure metadata only, without result validation. */
  outputSchemaJson?: JsonSchema;
  /** Catalog navigation hints, without execution authority. */
  discovery?: ToolDiscoveryMetadata;
  parameters?: unknown;
  providerOptions?: unknown;
  execute?: Tool["execute"] | HostToolExecute;
  mcp?: ToolConfig["mcp"];
  /**
   * Require a person other than the run starter to approve each call before it runs. Without an
   * approval channel in the execution context the call fails.
   */
  approval?: ToolApprovalPolicy;
  /**
   * The approval the tool's source asks for before it runs a call (for example a project tool run in the project's
   * own process). The host does not ask under it; agent approval rules combine with it so one request covers both.
   */
  sourceApproval?: ToolApprovalPolicy;
};

/** Public API contract for host tool set. */
export type HostToolSet = Record<string, HostToolDefinition>;

type RunnableHostToolDefinition = HostToolDefinition & {
  description: string;
  execute: HostToolExecute;
};

/** Options accepted by host tool materialization. */
export interface HostToolMaterializationOptions {
  generateToolCallId?: (toolName: string) => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !arrayIsArray(value);
}

/** Detect a contract `Schema<T>` value produced by defineSchema. */
function isSchemaLike(value: unknown): value is Schema<unknown> {
  if (!isRecord(value)) return false;
  if (typeof value.parse !== "function") return false;
  // Contract Schema<T> brand from the ext-schema-zod adapter.
  if ("__zod" in value) return true;
  // defineSchema wrapper without a brand yet — match on the contract surface.
  return "_output" in value && typeof value.safeParse === "function";
}

function hasPrecomputedSchema(input: {
  inputSchema?: unknown;
  inputSchemaJson?: unknown;
}): boolean {
  return isRecord(input.inputSchemaJson) &&
    (input.inputSchema === undefined || isRecord(input.inputSchema));
}

function isHostToolDefinition(value: unknown): value is RunnableHostToolDefinition {
  return (
    isRecord(value) &&
    typeof value.description === "string" &&
    (
      isSchemaLike(value.inputSchema) ||
      hasPrecomputedSchema(value)
    ) &&
    typeof value.execute === "function"
  );
}

function defaultToolCallId(toolName: string): string {
  return `${toolName}-${crypto.randomUUID()}`;
}

function snapshotHostToolDefinition(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const descriptors = objectGetOwnPropertyDescriptors(value);
  const snapshot: Record<string, unknown> = objectCreate(null);
  const keys = objectKeys(descriptors);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const descriptor = descriptors[key];
    if (descriptor && objectHasOwn(descriptor, "value")) {
      defineOwnDataProperty(snapshot, key, descriptor.value, { enumerable: true });
    }
  }
  const prototypeFields: (keyof HostToolDefinition)[] = [
    "description",
    "execute",
    "inputSchema",
    "inputSchemaJson",
    "outputSchemaJson",
    "discovery",
    "display",
    "mcp",
    "sensitiveArguments",
  ];
  for (let index = 0; index < prototypeFields.length; index++) {
    const key = prototypeFields[index]!;
    if (objectHasOwn(snapshot, key)) continue;
    let current: Record<string, unknown> | null = value;
    for (let depth = 0; current !== null && current !== objectPrototype && depth < 128; depth++) {
      const descriptor = objectGetOwnPropertyDescriptor(current, key);
      if (descriptor !== undefined) {
        if (objectHasOwn(descriptor, "value")) {
          defineOwnDataProperty(snapshot, key, descriptor.value, { enumerable: true });
        }
        break;
      }
      current = objectGetPrototypeOf(current);
    }
  }
  return snapshot;
}

/**
 * A trusted platform definition may advertise its provider schema through an own
 * `inputSchemaJson` getter (load_skill does, and its read refreshes reference
 * authorization). Data-only snapshots drop it, so return it for forwarding.
 * Accessors on untrusted definitions are never read.
 */
function getTrustedAdvertisedSchemaGetter(value: unknown): (() => unknown) | undefined {
  if (!hasTrustedHostToolProvenance(value)) return undefined;
  const descriptor = objectGetOwnPropertyDescriptor(value as object, "inputSchemaJson");
  if (descriptor === undefined || objectHasOwn(descriptor, "value")) return undefined;
  return typeof descriptor.get === "function" ? descriptor.get : undefined;
}

function forwardAdvertisedInputSchema(
  materializedTool: Tool,
  originalDefinition: unknown,
  getter: () => unknown,
): void {
  const fallback = materializedTool.inputSchemaJson;
  const descriptor = objectCreate(null) as PropertyDescriptor;
  descriptor.configurable = true;
  descriptor.enumerable = true;
  // Read through the original on every access so the getter's side effects
  // still run, with the same bound `dynamicTool` applies to declared schemas.
  descriptor.get = () =>
    snapshotJsonSchemaObject(apply(getter, originalDefinition, []) as JsonSchema) ?? fallback;
  apply(objectDefineProperty, Object, [materializedTool, "inputSchemaJson", descriptor]);
}

function normalizeExecutionContext(
  toolName: string,
  context: ToolExecutionContext | undefined,
  options: HostToolMaterializationOptions,
): ToolExecutionContext {
  // The runtime already stamps invocation identity. Preserve its private host
  // associations and non-enumerable platform callback for source-owned tools.
  if (typeof context?.toolCallId === "string" && context.toolCallId.length > 0) return context;
  const toolCallId = typeof context?.toolCallId === "string" && context.toolCallId.length > 0
    ? context.toolCallId
    : (options.generateToolCallId ?? defaultToolCallId)(toolName);

  const normalized = {
    ...(isRecord(context) ? context : {}),
    toolCallId,
  };
  inheritProviderObservedSkillBodies(context, normalized);
  return normalized;
}

/**
 * The input check a gated host tool runs before asking: the definition's own schema parser, the
 * same one its ungated call runs, captured once so a later change to the schema cannot skip it.
 */
/** @internal A parser for a tool's input schema that reports a failure as the tool's input validation error. */
export function captureHostInputParser(
  schema: unknown,
): ((toolName: string, input: unknown) => unknown) | undefined {
  if (!isRecord(schema) || typeof schema.parse !== "function") return undefined;
  const parse = schema.parse;
  return (toolName, input) => {
    try {
      return apply(parse, schema, [input]);
    } catch (error) {
      throw toError(
        createError({
          type: "agent",
          message: `Tool "${toolName}" input validation failed: ${getErrorMessage(error)}`,
        }),
      );
    }
  };
}

/** The arguments a grant names: the validated input when it is plain JSON, else the approved snapshot. */
function grantableArguments(
  toolName: string,
  validated: unknown,
  approved: Record<string, unknown>,
): Record<string, unknown> {
  if (validated === approved) return approved;
  try {
    return snapshotToolApprovalArguments(toolName, validated);
  } catch {
    return approved;
  }
}

/** Marks an invalid approval policy, so tool creation rethrows it instead of skipping the tool. */
class InvalidHostToolApproval extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super("Invalid host tool approval policy");
    this.cause = cause;
  }
}

function snapshotHostToolApproval(
  ...args: Parameters<typeof snapshotToolApprovalPolicy>
): ReturnType<typeof snapshotToolApprovalPolicy> {
  try {
    return snapshotToolApprovalPolicy(...args);
  } catch (error) {
    throw new InvalidHostToolApproval(error);
  }
}

/**
 * Keep a host tool's declared title on the tool it materializes as, where an approval reads it (an agent rule's
 * approval covers the call before the tool's own gate, so that gate never shows it). A title in its MCP metadata wins,
 * as on every approval path, and a title an approval could not show is left out, so it never blocks the listing.
 */
function carryHostToolTitle(materialized: Tool, definition: HostToolDefinition): void {
  const title = toolApprovalTitle(ownToolTitle(definition));
  if (title === undefined || ownToolTitle(materialized.mcp) !== undefined) return;
  materialized.mcp = { ...materialized.mcp, title };
}

/** Create tools from host definitions. */
export function createToolsFromHostDefinitions(
  definitions: HostToolSet,
  options?: HostToolMaterializationOptions,
): ToolSet;
/** Create tools from host definitions. */
export function createToolsFromHostDefinitions(
  definitions: Record<string, unknown>,
  options?: HostToolMaterializationOptions,
): ToolSet;
/** Create tools from host definitions. */
export function createToolsFromHostDefinitions(
  definitions: Record<string, unknown>,
  options: HostToolMaterializationOptions = {},
): ToolSet {
  const tools: ToolSet = {};

  const entries = apply(objectEntries, Object, [definitions]) as Array<[string, unknown]>;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const toolName = entry[0];
    const originalDefinition = entry[1];
    const definition = snapshotHostToolDefinition(originalDefinition);
    if (!isHostToolDefinition(definition)) continue;

    // A gated tool asks under the name it is exposed as, which its execute reads from `this.id`
    // (see below); every other tool keeps its original receiver.
    const ownApproval = objectHasOwn(definition, "approval") ? definition.approval : undefined;
    // A tool with an approval function decides each call in its own execute, so its marker is not
    // a host policy: asking under it would add a gate the function may have decided against.
    const perCallApproval = isPerCallToolApprovalPolicy(ownApproval);
    const declaredApproval = perCallApproval ? undefined : ownApproval;
    const receiverNamed = (name: string) =>
      objectCreate(originalDefinition as object, { id: { value: name, enumerable: true } });
    const execute = async (input: unknown, context: ToolExecutionContext | undefined) =>
      await apply(definition.execute, originalDefinition, [
        input,
        normalizeExecutionContext(toolName, context, options),
      ]);
    if (isConfirmingExecute(definition.execute)) markConfirmingExecute(execute);

    try {
      let materializedTool: Tool | undefined;
      if (definition.inputSchemaJson) {
        const config = {
          __proto__: null,
          id: toolName,
          description: definition.description,
          display: definition.display,
          inputSchema: definition.inputSchema,
          inputSchemaJson: definition.inputSchemaJson,
          ...(definition.outputSchemaJson === undefined
            ? {}
            : { outputSchemaJson: definition.outputSchemaJson }),
          execute,
          mcp: definition.mcp,
          delegatedPlatformTools: definition.delegatedPlatformTools,
          actsForPerson: definition.actsForPerson,
          sensitiveArguments: definition.sensitiveArguments,
        };
        materializedTool = dynamicTool(config);
      } else if (isSchemaLike(definition.inputSchema)) {
        const config = {
          __proto__: null,
          id: toolName,
          description: definition.description,
          display: definition.display,
          inputSchema: definition.inputSchema,
          execute,
          mcp: definition.mcp,
          delegatedPlatformTools: definition.delegatedPlatformTools,
          actsForPerson: definition.actsForPerson,
          sensitiveArguments: definition.sensitiveArguments,
        };
        materializedTool = tool(config);
        if (definition.outputSchemaJson !== undefined) {
          // `tool()` derives output contracts from a Schema only; carry the
          // declared JSON contract with the same bounds `dynamicTool` applies.
          const outputSchemaJson = snapshotJsonSchemaObject(definition.outputSchemaJson);
          if (!outputSchemaJson) {
            throw new TypeError("outputSchemaJson must be a bounded JSON Schema object");
          }
          materializedTool.outputSchemaJson = outputSchemaJson;
        }
      }
      if (materializedTool) carryHostToolTitle(materializedTool, definition);
      const approval = materializedTool
        ? snapshotHostToolApproval(declaredApproval, toolName, materializedTool.inputSchemaJson)
        : undefined;
      // An execute that parses its own input with the definition's own schema (a `tool()` or
      // `dynamicTool()` execute, or a gated host execute reached through an alias) gets the input as
      // called, so what runs is one parse of it: parsing the parsed value again could reject it or
      // transform it twice. An execute with another schema gets the definition's parsed input, so
      // that schema's defaults and transforms still apply.
      const inner = readSelfParsingExecute(definition.execute);
      const leavesStart = inner !== undefined || isConfirmingExecute(definition.execute);
      const forwardsAsCalled = inner !== undefined && inner.inputSchema === definition.inputSchema;
      // When the definition runs a gated execute, one request satisfies both gates: each
      // strictness wins, and the grant below covers the inner policy, so the inner gate never
      // opens a second request for the same call.
      const askPolicy = approval && inner?.approval
        ? combineToolApprovalPolicies(approval, inner.approval)
        : approval;
      if (materializedTool && askPolicy) {
        // The materialized tool stays gated, and a later alias of it asks under the outer name.
        defineOwnDataProperty(materializedTool, "approval", askPolicy, {
          enumerable: true,
          configurable: true,
          writable: false,
        });
        const output = withToolApprovalRefusalOutput(
          materializedTool.outputSchema,
          materializedTool.outputSchemaJson,
        );
        if (materializedTool.outputSchema !== undefined) {
          materializedTool.outputSchema = output.outputSchema;
        }
        if (materializedTool.outputSchemaJson !== undefined) {
          materializedTool.outputSchemaJson = output.outputSchemaJson;
        }
        // The gated call validates its input with the same schema the ungated call does, before
        // asking: a checker never approves a call that could not run, and the call never runs on
        // input its schema rejects.
        const parseInput = captureHostInputParser(definition.inputSchema);
        const gatedTool = materializedTool;
        // The gate is enforced here, whatever built the definition's execute. When that execute
        // is a gated `tool()` execute, the receiver carries this approval so it does not ask again.
        materializedTool.execute = async function (
          this: { id?: unknown } | undefined,
          input: unknown,
          context: ToolExecutionContext | undefined,
        ) {
          const name = typeof this?.id === "string" && this.id.length > 0 ? this.id : toolName;
          const executionContext = normalizeExecutionContext(toolName, context, options);
          const args = snapshotToolApprovalArguments(name, input);
          const validated = parseInput ? parseInput(name, args) : args;
          const refusal = await askToolCallApproval(this, name, askPolicy, args, executionContext, {
            title: ownToolTitle(gatedTool.mcp, definition),
            inputSchema: gatedTool.inputSchemaJson,
            sensitiveArguments: gatedTool.sensitiveArguments,
          });
          if (refusal) return refusal;
          throwIfRunCancelled(executionContext);
          // An execute that confirms its own calls does so after an approval it may still ask for.
          const starting = leavesStart
            ? undefined
            : confirmRunningToolStart(name, true, executionContext);
          if (starting) await starting;
          const receiver = receiverNamed(name);
          // The grant names the input the inner execute receives: a self-parsing execute matches
          // it against the input as called, anything else gets the validated input. Validated
          // input that is not plain JSON cannot be granted, and an inner gated tool then asks.
          grantToolCallApproval(
            receiver,
            name,
            askPolicy,
            forwardsAsCalled ? args : grantableArguments(name, validated, args),
          );
          try {
            return await apply(definition.execute, receiver, [
              forwardsAsCalled ? args : validated,
              executionContext,
            ]);
          } finally {
            revokeToolCallApproval(receiver);
          }
        };
        markSelfParsingExecute(materializedTool.execute, {
          inputSchema: definition.inputSchema,
          approval: askPolicy,
        });
      }
      if (materializedTool && !askPolicy && forwardsAsCalled) {
        // The inner execute parses with this same schema, so it gets the input as called. It is a
        // framework execute that reads only the name from its receiver, so the receiver an alias
        // calls with is passed on: an approval the alias granted on it reaches an inner gate.
        materializedTool.execute = async function (
          this: unknown,
          input: unknown,
          context: ToolExecutionContext | undefined,
        ) {
          return await apply(definition.execute, this ?? originalDefinition, [
            input,
            normalizeExecutionContext(toolName, context, options),
          ]);
        };
        markSelfParsingExecute(materializedTool.execute, {
          inputSchema: definition.inputSchema,
          approval: inner.approval,
        });
      }
      if (materializedTool && !askPolicy && perCallApproval) {
        // Still gated, by the function: readers of the tool and later wrappers see the marker.
        defineOwnDataProperty(materializedTool, "approval", ownApproval, {
          enumerable: true,
          configurable: true,
          writable: false,
        });
      }
      const advertisedSchemaGetter = materializedTool && !definition.inputSchemaJson
        ? getTrustedAdvertisedSchemaGetter(originalDefinition)
        : undefined;
      if (materializedTool && advertisedSchemaGetter) {
        forwardAdvertisedInputSchema(materializedTool, originalDefinition, advertisedSchemaGetter);
      }
      if (materializedTool && !askPolicy && objectHasOwn(definition, "sourceApproval")) {
        const sourceApproval = definition.sourceApproval as ToolApprovalPolicy | undefined;
        if (sourceApproval) {
          markSourceToolApproval(
            materializedTool,
            isPerCallToolApprovalPolicy(sourceApproval) ? sourceApproval : snapshotHostToolApproval(
              sourceApproval,
              toolName,
              materializedTool.inputSchemaJson,
            )!,
          );
        }
      }
      if (materializedTool) {
        copyToolDiscoveryMetadata(definition, materializedTool);
        const canonicalRemoteToolName = getRemoteToolProvenance(originalDefinition);
        const toolWithRemoteProvenance = canonicalRemoteToolName
          ? markRemoteToolProvenance(materializedTool, canonicalRemoteToolName)
          : materializedTool;
        defineOwnDataProperty(
          tools,
          toolName,
          inheritTrustedHostToolProvenance(
            originalDefinition,
            inheritFrameworkSkillLoader(originalDefinition, toolWithRemoteProvenance),
          ),
          { enumerable: true, configurable: true, writable: true },
        );
      }
    } catch (error) {
      // An invalid approval policy is a definition error, never a reason to drop the gate quietly.
      if (error instanceof InvalidHostToolApproval) throw error.cause;
      agentLogger.warn("Skipping host tool: schema conversion failed", {
        toolName,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      continue;
    }
  }

  return tools;
}
