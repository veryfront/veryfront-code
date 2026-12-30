import { readSignal, signalFields } from "#veryfront/utils/legacy-signal.ts";
import { defineOwnDataProperty } from "#veryfront/security/own-data-property.ts";
import { getMCPRegistry } from "./registry.ts";
import { executeTool } from "#veryfront/tool";
import type { ToolExecutionContext } from "#veryfront/tool";
import type { Tool } from "#veryfront/tool/types.ts";
import { tryResolve } from "#veryfront/extensions/contracts.ts";
import type {
  JsonSchema,
  JsonSchemaValidationFunction,
  SchemaValidator,
} from "#veryfront/extensions/schema/index.ts";
import { zodToJsonSchema } from "#veryfront/tool/schema/index.ts";
import {
  readToolDiscoveryMetadata,
  TOOL_DISCOVERY_META_KEY,
} from "#veryfront/tool/discovery-metadata.ts";
import { snapshotJsonSchemaObject } from "#veryfront/schemas/schema-input.ts";
import { resourceRegistry } from "#veryfront/resource";
import { resourcePatternToUriTemplate } from "#veryfront/resource/pattern.ts";
import { promptRegistry } from "#veryfront/prompt";
import type { MCPServerConfig, ToolListEntry } from "./types.ts";
import { CONFIG_INVALID, createError, toError } from "#veryfront/errors";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { VERSION } from "#veryfront/utils/version.ts";
import { logger as baseLogger } from "#veryfront/utils";
import { createMCPHTTPHandler } from "./http-transport.ts";
import { SessionManager } from "./session.ts";
import { TaskStore } from "./task-store.ts";

const logger = baseLogger.component("mcp-server");
const MAX_CONTEXT_HEADER_LENGTH = 255;
const PROJECT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

type JSONRPCParams = Record<string, unknown> | unknown[];

// Snapshots a tool's JSON output contract through descriptor reads only, so
// schema accessors, proxies and toJSON hooks never run. Returns undefined
// without a contract and null for a contract that cannot be snapshotted.
function snapshotOutputContract(tool: Tool): JsonSchema | null | undefined {
  if (tool.outputSchemaJson !== undefined) {
    return snapshotJsonSchemaObject(tool.outputSchemaJson) ?? null;
  }
  if (tool.outputSchema === undefined) return undefined;
  try {
    return snapshotJsonSchemaObject(zodToJsonSchema(tool.outputSchema)) ?? null;
  } catch {
    return null;
  }
}

function mcpOutputSchema(contract: JsonSchema | null | undefined): JsonSchema | undefined {
  return contract?.type === "object" ? contract : undefined;
}

interface CompiledOutputContract {
  validator: SchemaValidator;
  content: string;
  check: JsonSchemaValidationFunction | null;
}

const compiledOutputContracts = new WeakMap<Tool, CompiledOutputContract>();

// Compiles a tool's output contract snapshot once per validator and schema
// content, so a schema edited in place is recompiled before its next use.
// Returns undefined when no compiler or contract is available and null when
// the contract does not snapshot or compile; compiler messages never reach
// MCP clients.
function compileOutputContract(
  tool: Tool,
  contract: JsonSchema | null | undefined,
): JsonSchemaValidationFunction | null | undefined {
  if (contract === undefined) return undefined;
  if (contract === null) return null;
  const validator = tryResolve<SchemaValidator>("SchemaValidator");
  if (!validator?.compileJsonSchema) return undefined;
  const content = JSON.stringify(contract);
  const cached = compiledOutputContracts.get(tool);
  if (cached?.validator === validator && cached.content === content) return cached.check;
  let check: JsonSchemaValidationFunction | null;
  try {
    check = validator.compileJsonSchema(contract);
  } catch {
    check = null;
  }
  compiledOutputContracts.set(tool, { validator, content, check });
  return check;
}

// A declared contract never yields a successful result without JSON text.
function contractText(tool: Tool, value: unknown): string {
  const text = JSON.stringify(value, null, 2);
  if (typeof text !== "string") {
    throw new Error(`Tool "${tool.id}" result does not serialize to JSON text`);
  }
  return text;
}

function invalidOutputContract(tool: Tool): Error {
  return new Error(`Tool "${tool.id}" has an invalid output contract`);
}

// MCP only advertises output schemas whose root is `type: "object"`. Contracts
// it cannot advertise (primitives, arrays, combinators) are still enforced, so
// a declared schema never lets a nonconforming result through as plain text.
async function validateUnadvertisedOutput(
  tool: Tool,
  contract: JsonSchema | null | undefined,
  result: unknown,
): Promise<unknown> {
  if (typeof tool.outputSchema?.safeParse === "function") {
    const validation = tool.outputSchema.safeParse(result);
    if (!validation.success) {
      throw new Error(`Tool "${tool.id}" result does not match its declared output schema`);
    }
    return validation.data;
  }
  if (tool.outputSchemaJson === undefined) return result;
  const check = compileOutputContract(tool, contract);
  if (check === undefined) return result;
  if (check === null) throw invalidOutputContract(tool);
  const validation = await check(result);
  if (!validation.success) {
    throw new Error(`Tool "${tool.id}" result does not match its declared output schema`);
  }
  return validation.value;
}

async function formatToolResult(tool: Tool, result: unknown): Promise<Record<string, unknown>> {
  const contract = snapshotOutputContract(tool);
  const outputSchema = mcpOutputSchema(contract);
  const check = outputSchema === undefined ? undefined : compileOutputContract(tool, contract);
  // Discovery omits a contract that does not compile, so such a tool returns a
  // text-only result. A native schema still validates it; a raw JSON contract
  // that cannot compile fails closed with a generic error.
  if (outputSchema === undefined || check === null) {
    const output = await validateUnadvertisedOutput(tool, contract, result);
    const text = contract === undefined
      ? JSON.stringify(output, null, 2)
      : contractText(tool, output);
    return { content: [{ type: "text", text }], isError: false };
  }
  if (typeof tool.outputSchema?.safeParse === "function") {
    const validation = tool.outputSchema.safeParse(result);
    if (!validation.success) {
      throw new Error(`Tool "${tool.id}" result does not match its declared output schema`);
    }
    if (
      validation.data === null || typeof validation.data !== "object" ||
      Array.isArray(validation.data)
    ) {
      throw new Error(`Tool "${tool.id}" must return an object for its MCP output contract`);
    }
    const text = contractText(tool, validation.data);
    const snapshot: unknown = JSON.parse(text);
    if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      throw new Error(`Tool "${tool.id}" must serialize an object for its MCP output contract`);
    }
    if (check) {
      const contractValidation = await check(snapshot);
      if (!contractValidation.success) {
        throw new Error(`Tool "${tool.id}" result does not match its declared output schema`);
      }
      return {
        content: [{ type: "text", text: JSON.stringify(contractValidation.value, null, 2) }],
        structuredContent: contractValidation.value,
        isError: false,
      };
    }
    return {
      content: [{ type: "text", text }],
      structuredContent: snapshot,
      isError: false,
    };
  }
  if (check === undefined) {
    return { content: [{ type: "text", text: contractText(tool, result) }], isError: false };
  }
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    throw new Error(`Tool "${tool.id}" must return an object for its MCP output contract`);
  }
  const validation = await check(result);
  if (!validation.success) {
    throw new Error(`Tool "${tool.id}" result does not match its declared output schema`);
  }
  return {
    content: [{ type: "text", text: JSON.stringify(validation.value, null, 2) }],
    structuredContent: validation.value,
    isError: false,
  };
}

class JsonRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function errorCode(error: unknown): number {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === "number") return code;
  }
  return -32603;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

function toParamsRecord(params: JSONRPCParams | undefined): Record<string, unknown> {
  if (!params || Array.isArray(params)) return {};
  return params;
}

function readAllowedHeader(
  request: Request,
  headerName: string,
  pattern: RegExp,
): string | undefined {
  const value = request.headers.get(headerName);
  if (!value || value.length > MAX_CONTEXT_HEADER_LENGTH || !pattern.test(value)) {
    return undefined;
  }
  return value;
}

interface JSONRPCRequest {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: JSONRPCParams;
}

interface JSONRPCResponse {
  jsonrpc: "2.0";
  id?: string | number;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface PendingTaskRun {
  promise: Promise<void>;
  abortController: AbortController;
}

function pendingRequestKey(
  requestId: string | number,
  sessionId?: string,
  caller?: string,
): string {
  return JSON.stringify([caller ?? null, sessionId ?? null, typeof requestId, requestId]);
}

async function callerKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return `bearer:${
    Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
  }`;
}

/**
 * Whether an Origin header points at the local loopback interface (any port).
 * Used as the default Origin allowlist when none is configured.
 */
function isLoopbackOrigin(origin: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(origin).hostname;
  } catch {
    return false;
  }
  return hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]";
}

const MCP_SUPPORTED_VERSIONS = ["2025-11-25", "2024-11-05"];

/**
 * Whether `tools/list` shows a tool to `caller`. Agent-owned tools are never
 * listed to MCP clients: external callers have no agent identity, so owned
 * capabilities are invisible here (and rejected at execution time by the
 * registry executor).
 */
function isListedFor(tool: Tool, caller: string | undefined): boolean {
  if (tool.mcp?.enabled === false) return false;
  if (tool.ownerAgentId !== undefined) return false;
  return tool.mcp?.requiresAuth !== true || caller !== undefined;
}

/** Implement mcpserver. */
export class MCPServer {
  private static LOG_LEVELS = [
    "debug",
    "info",
    "notice",
    "warning",
    "error",
    "critical",
    "alert",
    "emergency",
  ] as const;
  private logLevel: typeof MCPServer.LOG_LEVELS[number] = "warning";
  private config: MCPServerConfig;
  private sessionManager = new SessionManager();
  private taskStore = new TaskStore();
  private pendingTasks = new Map<string, PendingTaskRun>();
  private pendingRequestAbortControllers = new Map<string, AbortController>();
  private clientCapabilities: Record<string, unknown> = {};
  private sessionCapabilities = new Map<string, Record<string, unknown>>();

  /** Callback for server-initiated notifications. Set by transport layer. */
  onNotification?: (notification: { jsonrpc: "2.0"; method: string; params?: unknown }) => void;

  constructor(config: MCPServerConfig) {
    MCPServer.validateAuthConfig(config);
    this.config = config;

    if (config.auth.type === "none") {
      logger.warn(
        "MCP server started with auth.type='none' (allowUnauthenticated) — all requests will be accepted",
      );
    }
  }

  /**
   * Fail-closed validation of the auth configuration (VULN-SRV-5).
   *
   * Historically, an unset `auth` field — or `{ type: "none" }` — silently
   * accepted every request with only a warning log. That meant an operator who
   * forgot to configure auth shipped an unauthenticated JSON-RPC surface.
   *
   * The new contract: `auth` is required, and the only way to accept
   * unauthenticated traffic is to explicitly set
   * `{ type: "none", allowUnauthenticated: true }`. Any other shape is
   * rejected at construction time.
   */
  private static validateAuthConfig(config: MCPServerConfig): void {
    const auth = (config as { auth?: unknown }).auth;

    if (auth === undefined || auth === null) {
      throw CONFIG_INVALID.create({
        detail: "MCP auth must be configured. For local dev, pass " +
          "{ auth: { type: 'none', allowUnauthenticated: true } } explicitly.",
      });
    }

    if (typeof auth !== "object") {
      throw CONFIG_INVALID.create({
        detail: "MCP auth must be an object. For local dev, pass " +
          "{ auth: { type: 'none', allowUnauthenticated: true } } explicitly.",
      });
    }

    const type = (auth as { type?: unknown }).type;

    if (type === "none") {
      const allow = (auth as { allowUnauthenticated?: unknown }).allowUnauthenticated;
      if (allow !== true) {
        throw CONFIG_INVALID.create({
          detail: "MCP auth type 'none' requires allowUnauthenticated: true to acknowledge " +
            "the server will accept all requests.",
        });
      }
      return;
    }

    if (type === "bearer") {
      return;
    }

    throw CONFIG_INVALID.create({
      detail: `MCP auth type '${String(type)}' is not supported. Use 'bearer' ` +
        "or { type: 'none', allowUnauthenticated: true } for explicit opt-in to " +
        "unauthenticated traffic.",
    });
  }

  notifyToolsChanged(): void {
    this.onNotification?.({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }

  notifyResourcesChanged(): void {
    this.onNotification?.({ jsonrpc: "2.0", method: "notifications/resources/list_changed" });
  }

  notifyPromptsChanged(): void {
    this.onNotification?.({ jsonrpc: "2.0", method: "notifications/prompts/list_changed" });
  }

  clientSupportsElicitation(mode: "form" | "url", sessionId?: string): boolean {
    const capabilities = sessionId
      ? this.sessionCapabilities.get(sessionId) ?? {}
      : this.clientCapabilities;
    const raw = capabilities.elicitation;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const elicitation = raw as Record<string, unknown>;
    // Per MCP spec: empty elicitation object implies basic form support (backwards compat)
    if (mode === "form" && Object.keys(elicitation).length === 0) return true;
    return mode in elicitation;
  }

  handleRequest(
    request: JSONRPCRequest,
    context?: ToolExecutionContext,
    sessionId?: string,
    caller?: string,
  ): Promise<JSONRPCResponse> {
    return withSpan(
      "mcp.handleRequest",
      async () => {
        try {
          const result = await this.dispatch(
            request.method,
            request.params,
            context,
            request.id,
            sessionId,
            caller,
          );
          return { jsonrpc: "2.0", id: request.id, result };
        } catch (error) {
          return {
            jsonrpc: "2.0",
            id: request.id,
            error: { code: errorCode(error), message: errorMessage(error) },
          };
        }
      },
      { "mcp.method": request.method },
    );
  }

  private dispatch(
    method: string,
    params: JSONRPCParams | undefined,
    context?: ToolExecutionContext,
    requestId?: string | number,
    sessionId?: string,
    caller?: string,
  ): Promise<unknown> {
    switch (method) {
      case "tools/list":
        return this.listTools(caller);
      case "tools/call":
        return this.callTool(params, context, requestId, sessionId, caller);
      case "resources/list":
        return this.listResources(params);
      case "resources/read":
        return this.readResource(params);
      case "resources/templates/list":
        return this.listResourceTemplates(params);
      case "prompts/list":
        return this.listPrompts(params);
      case "prompts/get":
        return this.getPrompt(params);
      case "initialize":
        return this.initialize(params);
      case "notifications/initialized":
        return Promise.resolve({});
      case "notifications/cancelled":
        return this.cancelRequest(params, sessionId, caller);
      case "completion/complete":
        return this.complete(params);
      case "logging/setLevel":
        return this.setLogLevel(params);
      case "tasks/get":
        return this.getTask(params, caller);
      case "tasks/result":
        return this.getTaskResult(params, caller);
      case "tasks/cancel":
        return this.cancelTask(params, caller);
      case "tasks/list":
        return this.listTasks(caller);
      default:
        throw toError(
          createError({
            type: "agent",
            message: `Unknown method: ${method}`,
          }),
        );
    }
  }

  private initialize(params: JSONRPCParams | undefined): Promise<Record<string, unknown>> {
    const p = toParamsRecord(params);
    const requested = typeof p.protocolVersion === "string" ? p.protocolVersion : undefined;
    const negotiated = requested && MCP_SUPPORTED_VERSIONS.includes(requested)
      ? requested
      : MCP_SUPPORTED_VERSIONS[0];

    const clientCaps = (p.capabilities ?? {}) as Record<string, unknown>;
    this.clientCapabilities = clientCaps;

    return Promise.resolve({
      protocolVersion: negotiated,
      serverInfo: {
        name: "veryfront-mcp",
        title: "Veryfront MCP Server",
        version: VERSION,
        description:
          "Veryfront development server tools for real-time errors, route preview, HMR control, and scaffolding",
      },
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: true, listChanged: true },
        prompts: { listChanged: true },
        completions: {},
        logging: {},
        tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
      },
      instructions:
        "Veryfront MCP server provides development tools. Use vf_get_errors to check for code errors, vf_get_logs for server logs, vf_scaffold for code generation, and vf_get_project_context for project structure.",
    });
  }

  private async listTools(caller?: string): Promise<{ tools: ToolListEntry[] }> {
    const registry = getMCPRegistry();
    const tools: ToolListEntry[] = [];

    for (const [id, tool] of registry.tools.entries()) {
      if (!isListedFor(tool, caller)) continue;

      const entry: ToolListEntry = {
        name: id,
        description: tool.description,
        inputSchema: tool.inputSchemaJson ?? zodToJsonSchema(tool.inputSchema),
      };
      const contract = snapshotOutputContract(tool);
      const outputSchema = mcpOutputSchema(contract);
      // An invalid output contract is omitted and must not break the rest of discovery.
      if (outputSchema !== undefined && compileOutputContract(tool, contract)) {
        entry.outputSchema = outputSchema;
      }
      if (tool.mcp?.title) entry.title = tool.mcp.title;
      if (tool.mcp?.annotations) entry.annotations = tool.mcp.annotations;
      const discovery = readToolDiscoveryMetadata(tool);
      if (discovery) {
        defineOwnDataProperty(entry, "_meta", { [TOOL_DISCOVERY_META_KEY]: discovery }, {
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      tools.push(entry);
    }

    return { tools };
  }

  private callTool(
    params: JSONRPCParams | undefined,
    context?: ToolExecutionContext,
    requestId?: string | number,
    sessionId?: string,
    caller?: string,
  ): Promise<Record<string, unknown>> {
    const p = toParamsRecord(params);
    const { name, arguments: args } = p;
    const meta = (p._meta ?? {}) as Record<string, unknown>;
    const rawToken = meta.progressToken;
    const progressToken = (typeof rawToken === "string" || typeof rawToken === "number")
      ? rawToken
      : undefined;

    if (!name) {
      throw toError(createError({ type: "agent", message: "Tool name is required" }));
    }

    const toolName = String(name);

    const registry = getMCPRegistry();
    const tool = registry.tools.get(toolName);
    if (!tool) {
      throw new JsonRpcError(-32602, `Unknown tool: ${toolName}`);
    }

    // Tools disabled for MCP are hidden from tools/list; reject calls to them
    // too so a client can't invoke a capability it was never offered.
    // Tools that require authentication are offered only to an authenticated
    // caller, and are refused like an unknown tool otherwise.
    if (tool.mcp?.enabled === false || (tool.mcp?.requiresAuth === true && caller === undefined)) {
      throw new JsonRpcError(-32601, `Unknown tool: ${toolName}`);
    }

    if (tool.inputSchema && typeof tool.inputSchema.parse === "function") {
      try {
        tool.inputSchema.parse(args ?? {});
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new JsonRpcError(-32602, `Invalid arguments for tool ${toolName}: ${message}`);
      }
    }

    const toolContext: ToolExecutionContext | undefined = progressToken !== undefined
      ? { ...context, progressToken }
      : context;

    // Async task mode: if the caller provides a `task` field, create a task
    // and run the tool in the background, returning the task immediately.
    const taskParam = p.task as { ttl?: number } | undefined;
    if (taskParam) {
      const MIN_TTL = 1000;
      const MAX_TTL = 3_600_000; // 1 hour
      const rawTtl = typeof taskParam.ttl === "number" ? taskParam.ttl : 60000;
      const ttl = Math.max(MIN_TTL, Math.min(MAX_TTL, rawTtl));
      const task = this.taskStore.create(ttl, caller);
      const abortController = new AbortController();
      const outerAbortSignal = readSignal(toolContext);
      const abortFromOuterSignal = () => abortController.abort();
      if (outerAbortSignal?.aborted) {
        abortController.abort();
      } else {
        outerAbortSignal?.addEventListener("abort", abortFromOuterSignal, { once: true });
      }
      const taskToolContext: ToolExecutionContext = {
        ...toolContext,
        ...signalFields(abortController.signal),
      };

      // Run tool in background, update task on completion
      const pending = withSpan(
        "mcp.callTool.async",
        async () => {
          try {
            const result = await executeTool(toolName, args, taskToolContext);
            this.taskStore.complete(task.taskId, await formatToolResult(tool, result));
          } catch (error) {
            if (this.taskStore.get(task.taskId, caller)?.status === "cancelled") {
              return;
            }
            const message = error instanceof Error ? error.message : String(error);
            logger.warn("Async tool execution failed", {
              tool: toolName,
              taskId: task.taskId,
              error: message,
            });
            this.taskStore.fail(task.taskId, message);
          }
        },
        { "mcp.tool.name": toolName, "mcp.task.id": task.taskId },
      ).finally(() => {
        outerAbortSignal?.removeEventListener("abort", abortFromOuterSignal);
        this.pendingTasks.delete(task.taskId);
      });
      this.pendingTasks.set(task.taskId, { promise: pending, abortController });

      return Promise.resolve({ task });
    }

    return withSpan(
      "mcp.callTool",
      async () => {
        const abortController = requestId === undefined ? undefined : new AbortController();
        const outerAbortSignal = readSignal(toolContext);
        const abortFromOuterSignal = () => abortController?.abort();
        if (abortController) {
          if (outerAbortSignal?.aborted) {
            abortController.abort();
          } else {
            outerAbortSignal?.addEventListener("abort", abortFromOuterSignal, { once: true });
          }
          this.pendingRequestAbortControllers.set(
            pendingRequestKey(requestId!, sessionId, caller),
            abortController,
          );
        }
        const foregroundToolContext: ToolExecutionContext | undefined = abortController
          ? { ...toolContext, ...signalFields(abortController.signal) }
          : toolContext;

        try {
          const result = await executeTool(toolName, args, foregroundToolContext);
          return await formatToolResult(tool, result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text", text: message }],
            isError: true,
          };
        } finally {
          if (requestId !== undefined) {
            this.pendingRequestAbortControllers.delete(
              pendingRequestKey(requestId, sessionId, caller),
            );
          }
          outerAbortSignal?.removeEventListener("abort", abortFromOuterSignal);
        }
      },
      { "mcp.tool.name": toolName },
    );
  }

  private listResourceTemplates(
    _params?: JSONRPCParams,
  ): Promise<{ resourceTemplates: Array<Record<string, unknown>> }> {
    const registry = getMCPRegistry();
    const templates: Array<Record<string, unknown>> = [];

    for (const [id, resource] of registry.resources.entries()) {
      if (resource.mcp?.enabled === false) continue;
      const uriTemplate = resourcePatternToUriTemplate(resource.pattern);
      if (uriTemplate !== undefined) {
        const entry: Record<string, unknown> = {
          uriTemplate,
          name: id,
          description: resource.description,
          mimeType: "application/json",
        };
        if (resource.title) entry.title = resource.title;
        templates.push(entry);
      }
    }

    return Promise.resolve({ resourceTemplates: templates });
  }

  private listResources(
    _params?: JSONRPCParams,
  ): Promise<{ resources: Array<Record<string, unknown>> }> {
    const registry = getMCPRegistry();
    const resources: Array<Record<string, unknown>> = [];

    for (const [id, resource] of registry.resources.entries()) {
      if (resource.mcp?.enabled === false) continue;
      if (resourcePatternToUriTemplate(resource.pattern) !== undefined) continue;
      const entry: Record<string, unknown> = {
        uri: resource.pattern,
        name: id,
        description: resource.description,
        mimeType: "application/json",
      };
      if (resource.title) entry.title = resource.title;
      resources.push(entry);
    }

    return Promise.resolve({ resources });
  }

  private readResource(params: JSONRPCParams | undefined): Promise<Record<string, unknown>> {
    const { uri } = toParamsRecord(params);

    if (!uri) {
      throw toError(
        createError({
          type: "agent",
          message: "Resource URI is required",
        }),
      );
    }

    const resourceUri = String(uri);

    return withSpan(
      "mcp.readResource",
      async () => {
        const resource = resourceRegistry.findByPattern(
          resourceUri,
          (candidate) => candidate.mcp?.enabled !== false,
        );

        if (!resource || resource.mcp?.enabled === false) {
          throw toError(
            createError({
              type: "agent",
              message: `Resource not found: ${resourceUri}`,
            }),
          );
        }

        const resourceParams = resourceRegistry.extractParams(resourceUri, resource.pattern);
        const data = await resource.load(resourceParams);

        return {
          contents: [
            {
              uri: resourceUri,
              mimeType: "application/json",
              text: JSON.stringify(data, null, 2),
            },
          ],
        };
      },
      { "mcp.resource.uri": resourceUri },
    );
  }

  private listPrompts(
    _params?: JSONRPCParams,
  ): Promise<{ prompts: Array<Record<string, unknown>> }> {
    const registry = getMCPRegistry();
    const prompts: Array<Record<string, unknown>> = [];

    for (const [id, promptInstance] of registry.prompts.entries()) {
      prompts.push({
        name: id,
        description: promptInstance.description,
      });
    }

    return Promise.resolve({ prompts });
  }

  private getPrompt(params: JSONRPCParams | undefined): Promise<Record<string, unknown>> {
    const { name, arguments: args } = toParamsRecord(params);

    if (!name) {
      throw toError(
        createError({
          type: "agent",
          message: "Prompt name is required",
        }),
      );
    }

    const promptName = String(name);

    return withSpan(
      "mcp.getPrompt",
      async () => {
        const content = await promptRegistry.getContent(
          promptName,
          args as Record<string, unknown> | undefined,
        );

        return {
          description: `Prompt: ${promptName}`,
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: content,
              },
            },
          ],
        };
      },
      { "mcp.prompt.name": promptName },
    );
  }

  private complete(
    _params: JSONRPCParams | undefined,
  ): Promise<{ completion: { values: string[]; total?: number; hasMore: boolean } }> {
    // Stub: returns empty completions for all refs.
    // Real logic will resolve values from resource templates and prompts.
    return Promise.resolve({
      completion: { values: [], total: 0, hasMore: false },
    });
  }

  /**
   * Emit a `notifications/message` log entry to the connected MCP client,
   * but only if `level` meets the minimum threshold set via `logging/setLevel`.
   * This is what makes `this.logLevel` functional rather than a no-op field.
   */
  private emitLogNotification(
    level: typeof MCPServer.LOG_LEVELS[number],
    message: string,
    data?: Record<string, unknown>,
  ): void {
    const emitIdx = MCPServer.LOG_LEVELS.indexOf(level);
    const minIdx = MCPServer.LOG_LEVELS.indexOf(this.logLevel);
    if (emitIdx < minIdx) return;
    this.onNotification?.({
      jsonrpc: "2.0",
      method: "notifications/message",
      params: { level, logger: "veryfront-mcp", data: { message, ...data } },
    });
  }

  private setLogLevel(
    params: JSONRPCParams | undefined,
  ): Promise<Record<string, unknown>> {
    const p = toParamsRecord(params);
    const level = p.level as string;
    if (
      !MCPServer.LOG_LEVELS.includes(
        level as typeof MCPServer.LOG_LEVELS[number],
      )
    ) {
      return Promise.reject(
        new JsonRpcError(
          -32602,
          `Invalid log level: ${level}. Valid levels: ${MCPServer.LOG_LEVELS.join(", ")}`,
        ),
      );
    }
    this.logLevel = level as typeof MCPServer.LOG_LEVELS[number];
    return Promise.resolve({});
  }

  private cancelRequest(
    params: JSONRPCParams | undefined,
    sessionId?: string,
    caller?: string,
  ): Promise<Record<string, unknown>> {
    const { requestId } = toParamsRecord(params);
    if (typeof requestId !== "string" && typeof requestId !== "number") {
      return Promise.resolve({});
    }

    this.pendingRequestAbortControllers.get(pendingRequestKey(requestId, sessionId, caller))
      ?.abort();
    return Promise.resolve({});
  }

  private getTask(
    params: JSONRPCParams | undefined,
    caller?: string,
  ): Promise<Record<string, unknown>> {
    const { taskId } = toParamsRecord(params);
    if (!taskId) {
      throw new JsonRpcError(-32602, "taskId is required");
    }
    const task = this.taskStore.get(String(taskId), caller);
    if (!task) {
      throw new JsonRpcError(-32602, `Task not found: ${taskId}`);
    }
    return Promise.resolve({ ...task });
  }

  private getTaskResult(
    params: JSONRPCParams | undefined,
    caller?: string,
  ): Promise<Record<string, unknown>> {
    const { taskId } = toParamsRecord(params);
    if (!taskId) {
      throw new JsonRpcError(-32602, "taskId is required");
    }
    const task = this.taskStore.get(String(taskId), caller);
    if (!task) {
      throw new JsonRpcError(-32602, `Task not found: ${taskId}`);
    }
    const result = this.taskStore.getResult(String(taskId), caller);
    if (result === undefined) {
      throw new JsonRpcError(-32002, "Task result is not yet available");
    }
    return Promise.resolve(result as Record<string, unknown>);
  }

  private cancelTask(
    params: JSONRPCParams | undefined,
    caller?: string,
  ): Promise<Record<string, unknown>> {
    const { taskId } = toParamsRecord(params);
    if (!taskId) {
      throw new JsonRpcError(-32602, "taskId is required");
    }
    const id = String(taskId);
    const task = this.taskStore.get(id, caller);
    if (!task) {
      throw new JsonRpcError(-32602, `Task not found: ${id}`);
    }
    if (!this.taskStore.cancel(id, caller)) {
      throw new JsonRpcError(-32002, `Cannot cancel task: ${id}`);
    }
    this.pendingTasks.get(id)?.abortController.abort();
    return Promise.resolve({ ...task });
  }

  private listTasks(caller?: string): Promise<Record<string, unknown>> {
    return Promise.resolve({ tasks: this.taskStore.list(caller) });
  }

  /** Wait for all background task executions to settle. Useful in tests. */
  waitForPendingTasks(): Promise<void> {
    return Promise.all(Array.from(this.pendingTasks.values(), (run) => run.promise)).then(() => {});
  }

  createHTTPHandler(): (request: Request) => Promise<Response> {
    return createMCPHTTPHandler({
      authEnabled: this.config.auth.type !== "none",
      getCORSHeaders: (requestOrigin) => this.getCORSHeaders(requestOrigin),
      validateAuth: (request) => this.validateAuth(request),
      identifyCaller: (request) => this.identifyCaller(request),
      handleRequest: (request, context, sessionId, caller) =>
        this.handleRequest(request, context, sessionId, caller),
      extractRequestContext: (request) => this.extractRequestContext(request),
      isOriginAllowed: (requestOrigin) => this.isOriginAllowed(requestOrigin),
      sessionCapabilities: this.sessionCapabilities,
      sessionManager: this.sessionManager,
    });
  }

  private extractRequestContext(request: Request): ToolExecutionContext | undefined {
    const context: ToolExecutionContext = {};

    const projectId = readAllowedHeader(request, "x-project-id", PROJECT_ID_PATTERN);
    if (projectId) {
      context.projectId = projectId;
    }

    return Object.keys(context).length > 0 ? context : undefined;
  }

  /**
   * Origin allowlist for the HTTP transport, enforced independently of the CORS
   * response configuration to defend against DNS-rebinding attacks. Non-browser
   * clients (no Origin header) are permitted. When explicit origins are
   * configured they are the allowlist; otherwise only loopback origins are
   * accepted so a default `auth: "none"` local server is not reachable from an
   * attacker-controlled page.
   */
  private isOriginAllowed(requestOrigin?: string | null): boolean {
    if (!requestOrigin) return true;

    const configuredOrigins = this.config.cors?.origins;
    if (configuredOrigins && configuredOrigins.length > 0) {
      return configuredOrigins.includes(requestOrigin);
    }

    return isLoopbackOrigin(requestOrigin);
  }

  // Parse strictly: accept only "Bearer <token>" (scheme case-insensitive) and
  // reject other/no-scheme headers rather than passing a malformed value on.
  private static readBearerToken(request: Request): string | undefined {
    const authHeader = request.headers.get("Authorization");
    if (!authHeader) return undefined;
    const bearerMatch = /^Bearer\s+(\S.*)$/i.exec(authHeader.trim());
    const token = (bearerMatch?.[1] ?? "").trim();
    return token || undefined;
  }

  /**
   * Key for the authenticated caller: a digest of its bearer token, so the
   * token itself is never retained. Undefined on an unauthenticated server.
   */
  private async identifyCaller(request: Request): Promise<string | undefined> {
    if (this.config.auth.type === "none") return undefined;
    const token = MCPServer.readBearerToken(request);
    return token === undefined ? undefined : await callerKey(token);
  }

  private async validateAuth(request: Request): Promise<boolean> {
    const auth = this.config.auth;
    if (auth.type === "none") return true;

    const token = MCPServer.readBearerToken(request);
    if (!token) return false;

    // When bearer auth is configured without a validate function, reject all requests
    if (!auth.validate) {
      logger.warn("Bearer auth configured without validate function — rejecting request");
      return false;
    }

    // z.function() in v4 doesn't carry arg/return types — cast to expected signature
    const validate = auth.validate as (token: string) => Promise<boolean>;
    return await validate(token);
  }

  private getCORSHeaders(requestOrigin?: string | null): Record<string, string> {
    if (!this.config.cors?.enabled) return {};

    const origins = this.config.cors.origins;
    if (!origins || origins.length === 0) return {};

    // Match request origin against the configured origins list
    const matchedOrigin = requestOrigin && origins.includes(requestOrigin)
      ? requestOrigin
      : undefined;

    if (!matchedOrigin) return {};

    return {
      "Access-Control-Allow-Origin": matchedOrigin,
      "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Session-Id, X-Project-Id",
      "Vary": "Origin",
    };
  }
}

/** Create mcpserver. */
export function createMCPServer(config: MCPServerConfig): MCPServer {
  return new MCPServer(config);
}
