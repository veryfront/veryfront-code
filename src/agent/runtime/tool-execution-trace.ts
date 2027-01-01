import { admitTerminalDispatch } from "./terminal-run-control.ts";
import { telemetryErrorType } from "#veryfront/observability/telemetry-error.ts";
import {
  setActiveSpanAttributes as setOtelActiveSpanAttributes,
  setActiveSpanErrorStatus as setOtelActiveSpanErrorStatus,
  withSpan,
} from "#veryfront/observability/tracing/otlp-setup.ts";
import type { SourceIntegrationPolicyManifest } from "#veryfront/integrations/source-policy.ts";
import {
  schemaToInputJsonSchema,
  tryCompileJsonSchemaValidator,
} from "#veryfront/schemas/json-schema.ts";
import { withPristineIntrinsics } from "#veryfront/schemas/pristine-intrinsics.ts";
import { isCallableContractSchema } from "#veryfront/schemas/schema-input.ts";
import { flatMapPrivateArray, somePrivateArray } from "#veryfront/security/private-array.ts";
import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import type { Tool, ToolDefinition, ToolExecutionContext } from "#veryfront/tool";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import type { SnapshotAgentToolApprovalRule } from "../tool-approval-rules.ts";
import type { Message, ToolResultPart } from "../types.ts";
import {
  bindRuntimeRemoteToolSourcesToCredentialOwner,
  constrainRuntimeRemoteToolSources,
  type getRuntimeRemoteToolSources,
} from "./mcp-server-tool-sources.ts";
import { getAgentRuntimeToolCallPart } from "./message-adapter.ts";
import { cloneStructuredValuePreservingOpaque } from "./message-commit-snapshot.ts";
import type { PermanentToolFailureRecord, RunHasTool } from "./permanent-tool-failures.ts";
import {
  runWithInlineMcpServersBlocked,
  runWithRuntimeRemoteToolSources,
} from "./remote-tool-source-context.ts";
import { getChildToolBoundary } from "./runtime-tool-config.ts";
import type { SensitiveToolInputs } from "./sensitive-tool-inputs.ts";
import {
  executeConfiguredTool,
  resolveConfiguredTool,
  type ToolConfigEntry,
} from "./tool-helpers.ts";
import { getToolResultError } from "./tool-result-continuation.ts";

const NativeError = Error;

type TraceAttributeValue = string | number | boolean;

export type RuntimeTraceAttributes = Record<string, TraceAttributeValue | undefined | null>;

export function estimateSerializedSizeBytes(value: unknown): number | undefined {
  try {
    const serialized = typeof value === "string" ? value : privateJsonStringify(value);
    if (serialized === undefined) return undefined;
    return utf8ByteLength(serialized);
  } catch {
    return undefined;
  }
}

export function compactRuntimeTraceAttributes(
  attributes: RuntimeTraceAttributes,
): Record<string, TraceAttributeValue> {
  return Object.fromEntries(
    Object.entries(attributes).filter(([, value]) =>
      typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ),
  ) as Record<string, TraceAttributeValue>;
}

export function buildRuntimeToolTraceAttributes(input: {
  mode: "generate" | "stream";
  agentId: string;
  toolName: string;
  toolCallId: string;
  context?: ToolExecutionContext;
  status?: "executing" | "completed" | "failed" | "blocked";
  providerExecuted?: boolean;
  inputSizeBytes?: number;
  outputSizeBytes?: number;
  errorType?: string;
}): Record<string, TraceAttributeValue> {
  return compactRuntimeTraceAttributes({
    "agent.id": input.agentId,
    "run.id": input.context?.runId,
    "project.id": input.context?.projectId,
    "project.slug": input.context?.projectSlug,
    "tool.name": input.toolName,
    "tool.call.id": input.toolCallId,
    "tool.id": input.toolCallId,
    "tool.status": input.status,
    "tool.provider_executed": input.providerExecuted,
    "tool.input.size_bytes": input.inputSizeBytes,
    "tool.output.size_bytes": input.outputSizeBytes,
    "agent.tool.execution_mode": input.mode,
    "agent.tool.status": input.status,
    "agent.tool.provider_executed": input.providerExecuted,
    "agent.tool.input.size_bytes": input.inputSizeBytes,
    "agent.tool.output.size_bytes": input.outputSizeBytes,
    "gen_ai.operation.name": "execute_tool",
    "gen_ai.agent.id": input.agentId,
    "gen_ai.tool.name": input.toolName,
    "gen_ai.tool.type": "function",
    "gen_ai.tool.call.id": input.toolCallId,
    // Deliberately no "error.message". Tool and provider error text is
    // caller-supplied and telemetry leaves the process; "error.type" is the
    // bounded classification, the same trade the workflow retry events make.
    "error.type": input.errorType,
  });
}

const freezeAdmitted = Object.freeze;

export interface AdmittedToolTurn {
  readonly start: number;
  readonly calls: readonly {
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
  }[];
}

export function snapshotAdmittedToolTurn(message: Message, start: number): AdmittedToolTurn {
  const calls = flatMapPrivateArray(message.parts, (part) => {
    const call = getAgentRuntimeToolCallPart(part);
    return call
      ? [freezeAdmitted({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        input: cloneStructuredValuePreservingOpaque(call.input),
      })]
      : [];
  });
  return freezeAdmitted({ start, calls: freezeAdmitted(calls) });
}

export function findAdmittedToolResult(
  messages: Message[],
  turn: AdmittedToolTurn,
  callId: string,
): ToolResultPart | undefined {
  for (let index = turn.start; index < messages.length; index++) {
    let result: ToolResultPart | undefined;
    const found = somePrivateArray(messages[index]!.parts, (part) => {
      if (part.type !== "tool-result" || part.toolCallId !== callId) return false;
      result = part as ToolResultPart;
      return true;
    });
    if (found) return result;
  }
  return undefined;
}

/** Whether the run's tool catalog has its own tool of this exact name. */
function configuredCatalogHasTool(input: {
  toolsConfig: boolean | Record<string, ToolConfigEntry> | undefined;
  frameworkLocalTools?: Record<string, Tool>;
  context: ToolExecutionContext;
}): RunHasTool {
  return (name) => {
    const config = input.toolsConfig;
    if (typeof config === "object" && Object.hasOwn(config, name)) return config[name] !== false;
    if (input.frameworkLocalTools && Object.hasOwn(input.frameworkLocalTools, name)) return true;
    return config === true && resolveConfiguredTool(config, name, input.context) !== null;
  };
}

/** Validate the full server contract without applying its defaults or transforms twice. */
export class ProxyInputValidationError extends NativeError {}

// Input contracts annotate coercion; that annotation is informational, not a validation keyword.
export function stripInputContractAnnotations<T>(value: T): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const schemaMaps = [
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "dependentSchemas",
  ];
  const schemaArrays = ["allOf", "anyOf", "oneOf", "prefixItems"];
  const schemaNodes = [
    "items",
    "additionalItems",
    "additionalProperties",
    "unevaluatedProperties",
    "unevaluatedItems",
    "contains",
    "not",
    "if",
    "then",
    "else",
    "propertyNames",
  ];
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => key !== "x-veryfront-coerce").map(([key, child]) => {
      if (schemaMaps.includes(key) && child && typeof child === "object" && !Array.isArray(child)) {
        return [
          key,
          Object.fromEntries(
            Object.entries(child).map((
              [name, schema],
            ) => [name, stripInputContractAnnotations(schema)]),
          ),
        ];
      }
      if ((schemaArrays.includes(key) || key === "items") && Array.isArray(child)) {
        return [key, child.map(stripInputContractAnnotations)];
      }
      return [key, schemaNodes.includes(key) ? stripInputContractAnnotations(child) : child];
    }),
  ) as T;
}

export async function validateProxyToolInput(
  definition: ToolDefinition,
  args: Record<string, unknown>,
  localTool?: Tool | null,
): Promise<void> {
  let accepted = false;
  try {
    const validator = withPristineIntrinsics(() => {
      let parameters = definition.parameters;
      if (localTool) {
        parameters = localTool.inputSchemaJson ?? definition.parameters;
        if (isCallableContractSchema(localTool.inputSchema)) {
          const inputContract = schemaToInputJsonSchema(localTool.inputSchema);
          if (!inputContract) throw new NativeError("Unavailable input contract");
          parameters = stripInputContractAnnotations(inputContract);
        }
      }
      return tryCompileJsonSchemaValidator(parameters);
    });
    if (!validator) throw new NativeError("Unavailable validator");
    const result = await withPristineIntrinsics(() => validator(args));
    accepted = result.success;
  } catch {
    throw new ProxyInputValidationError(
      "Proxy input schema cannot be validated; the tool did not run.",
    );
  }
  if (!accepted) {
    throw new ProxyInputValidationError("Proxy input validation failed; the tool did not run.");
  }
}

export async function traceConfiguredToolExecution(input: {
  mode: "generate" | "stream";
  agentId: string;
  toolName: string;
  envelopeName?: string;
  proxyDefinition?: ToolDefinition;
  toolCallId: string;
  args: Record<string, unknown>;
  admittedTurn: AdmittedToolTurn;
  owner: Message[];
  /** The run's permanent tool failure record. */
  failures: PermanentToolFailureRecord;
  prepareTerminalDispatch: () => Promise<void>;
  toolsConfig: boolean | Record<string, ToolConfigEntry> | undefined;
  context: ToolExecutionContext;
  allowedRemoteToolNames: string[] | undefined;
  remoteToolSources: ReturnType<typeof getRuntimeRemoteToolSources>;
  /** The run blocks inline MCP servers; agents this tool invokes inherit the block. */
  inlineMcpServersBlocked: boolean;
  sourceIntegrationPolicy: SourceIntegrationPolicyManifest | undefined;
  strictConfiguredToolsOnly?: boolean;
  frameworkLocalTools?: Record<string, Tool>;
  /** The agent's tool approval rules, applied to this call. */
  toolApprovalRules?: readonly SnapshotAgentToolApprovalRule[];
  forwardedRemoteToolDefinitions?: ToolDefinition[];
  /** Holds the values `args` has masked; the tool runs with the exact ones. */
  sensitiveInputs?: SensitiveToolInputs;
}): Promise<unknown> {
  admitTerminalDispatch(input.context, {
    callId: input.toolCallId,
    callName: input.envelopeName ?? input.toolName,
    agentId: input.agentId,
    turn: input.admittedTurn,
    owner: input.owner,
  }, input.prepareTerminalDispatch);
  const inputSizeBytes = estimateSerializedSizeBytes(input.args);
  return await withSpan(
    "agent.tool_execute",
    async () => {
      setOtelActiveSpanAttributes(
        buildRuntimeToolTraceAttributes({
          mode: input.mode,
          agentId: input.agentId,
          toolName: input.toolName,
          toolCallId: input.toolCallId,
          context: input.context,
          status: "executing",
          providerExecuted: false,
          inputSizeBytes,
        }),
      );
      // A tool that already failed for good in this run is not called again.
      const hasTool = configuredCatalogHasTool(input);
      const refusal = input.failures.refuse(input.toolName, input.args, hasTool);
      try {
        if (refusal !== undefined) throw refusal;
        const exactArgs = input.sensitiveInputs?.exactInput(
          input.toolCallId,
          input.toolName,
          input.args,
        ) ?? input.args;
        if (input.proxyDefinition) {
          const localTool = input.frameworkLocalTools?.[input.toolName] ??
            resolveConfiguredTool(input.toolsConfig, input.toolName, input.context, {
              allowIntegrationStyleConcreteTools: true,
            });
          await validateProxyToolInput(input.proxyDefinition, exactArgs, localTool);
        }
        const inheritedRemoteToolSources = bindRuntimeRemoteToolSourcesToCredentialOwner(
          constrainRuntimeRemoteToolSources(
            input.remoteToolSources,
            input.allowedRemoteToolNames,
            getChildToolBoundary(input.allowedRemoteToolNames, input.toolName),
          ),
          input.context,
        );
        const executeTool = () =>
          runWithRuntimeRemoteToolSources(
            inheritedRemoteToolSources,
            () =>
              executeConfiguredTool(
                input.toolName,
                exactArgs,
                input.toolsConfig,
                input.context,
                input.allowedRemoteToolNames,
                input.remoteToolSources,
                input.sourceIntegrationPolicy,
                {
                  strictConfiguredToolsOnly: input.strictConfiguredToolsOnly,
                  frameworkLocalTools: input.frameworkLocalTools,
                  toolApprovalRules: input.toolApprovalRules,
                  forwardedRemoteToolDefinitions: input.forwardedRemoteToolDefinitions,
                },
              ),
          );
        // Agents this tool invokes inherit the run's inline MCP servers block.
        const result = await (input.inlineMcpServersBlocked
          ? runWithInlineMcpServersBlocked(executeTool)
          : executeTool());
        const resultError = getToolResultError(result);
        if (resultError !== undefined) {
          // Identify the tool, not the failure text: `resultError` is a raw
          // string, which reaches the wire unchanged through both the span
          // status and the recorded exception.
          setOtelActiveSpanErrorStatus(new NativeError(`Tool "${input.toolName}" failed`));
        }
        setOtelActiveSpanAttributes(
          buildRuntimeToolTraceAttributes({
            mode: input.mode,
            agentId: input.agentId,
            toolName: input.toolName,
            toolCallId: input.toolCallId,
            context: input.context,
            status: resultError === undefined ? "completed" : "failed",
            providerExecuted: false,
            inputSizeBytes,
            outputSizeBytes: estimateSerializedSizeBytes(result),
            errorType: resultError === undefined ? undefined : "ToolResultError",
          }),
        );
        return result;
      } catch (thrown) {
        const error = input.sensitiveInputs?.scrubError(input.toolCallId, thrown) ?? thrown;
        setOtelActiveSpanAttributes({
          ...buildRuntimeToolTraceAttributes({
            mode: input.mode,
            agentId: input.agentId,
            toolName: input.toolName,
            toolCallId: input.toolCallId,
            context: input.context,
            status: "failed",
            providerExecuted: false,
            inputSizeBytes,
            errorType: telemetryErrorType(error),
          }),
        });
        throw error === refusal ? error : input.failures.record(input.toolName, error, hasTool);
      }
    },
    buildRuntimeToolTraceAttributes({
      mode: input.mode,
      agentId: input.agentId,
      toolName: input.toolName,
      toolCallId: input.toolCallId,
      context: input.context,
      status: "executing",
      providerExecuted: false,
      inputSizeBytes,
    }),
  );
}

export async function traceProviderExecutedTool(input: {
  mode: "generate" | "stream";
  agentId: string;
  toolName: string;
  toolCallId: string;
  context?: ToolExecutionContext;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
}): Promise<void> {
  const status = input.isError === true ? "failed" : "completed";
  const hasError = input.isError === true;
  await withSpan(
    "agent.tool_execute",
    async () => {
      if (hasError) {
        setOtelActiveSpanErrorStatus(new NativeError(`Tool "${input.toolName}" failed`));
      }
      setOtelActiveSpanAttributes(
        buildRuntimeToolTraceAttributes({
          ...input,
          status,
          providerExecuted: true,
          inputSizeBytes: estimateSerializedSizeBytes(input.args),
          outputSizeBytes: estimateSerializedSizeBytes(input.result),
          errorType: hasError ? "ProviderExecutedToolError" : undefined,
        }),
      );
    },
    buildRuntimeToolTraceAttributes({
      ...input,
      status,
      providerExecuted: true,
      inputSizeBytes: estimateSerializedSizeBytes(input.args),
      outputSizeBytes: estimateSerializedSizeBytes(input.result),
      errorType: hasError ? "ProviderExecutedToolError" : undefined,
    }),
  );
}
