/**
 * MCP Dev Server
 *
 * Exposes dev server functionality via MCP (Model Context Protocol).
 * Supports stdio transport for local editors and loopback HTTP transport for
 * browser integrations during `veryfront dev`.
 */

import { cwd, readTextFile, type StdinReader } from "veryfront/internal/platform";
import { createHttpServer, type HttpServer } from "veryfront/platform/http";
import { isTrustedLocalControlRequest } from "#cli/local-control-request";
import { cliLogger } from "#cli/utils";
import { withSpan } from "veryfront/internal/observability/otlp-setup";
import { createIssuesManager } from "veryfront/issues";
import type { ToolListEntry } from "../../src/mcp/types.ts";
import { getErrorCollector } from "#cli/observability/error-collector";
import { getLogBuffer } from "#cli/observability/log-buffer";
import { isRequestBodyTooLargeError, readBodyWithLimit } from "veryfront/security";
import { zodToJsonSchema } from "veryfront/tool/schema";
import { allTools, getTool, setServerStartTime } from "./tools.ts";
import { removeMcpConnection, saveMcpConnection } from "./connection-file.ts";
import { startStdioJsonRpc } from "./stdio.ts";
import {
  buildInitializeResult,
  errorResponse,
  internalError,
  invalidRequestError,
  JsonRpcError,
  type JSONRPCRequest,
  JSONRPCRequestSchema,
  type JSONRPCResponse,
  parseError,
  PromptsGetParamsSchema,
  ResourcesReadParamsSchema,
  successResponse,
  ToolsCallParamsSchema,
} from "./jsonrpc.ts";

export interface MCPServerConfig {
  /** Enable stdio transport (for Claude Code, Cursor, etc.) */
  stdio?: boolean;
  /** Loopback HTTP port used by local development integrations. */
  httpPort?: number;
  /** Save local HTTP connection settings in the user configuration directory. */
  persistHttpConnection?: boolean;
  /** Called after the HTTP listener is bound, including its OS-assigned port when `httpPort` is 0. */
  onHttpListen?: (address: { hostname: string; port: number }) => void;
  /** Server name for MCP protocol */
  serverName?: string;
  /** Server version */
  serverVersion?: string;
}

export class MCPDevServer {
  private config: MCPServerConfig;
  private running = false;
  private httpToken = "";
  private connectionReady: Promise<void> = Promise.resolve();
  private boundHttpPort?: number;

  /** Connection settings for this process. Treat headers as private. */
  getHttpHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.httpToken}` };
  }
  private stdinReader: StdinReader | null = null;
  private httpServer: HttpServer | null = null;
  private httpServePromise: Promise<void> | null = null;

  constructor(config: MCPServerConfig = {}) {
    this.config = {
      serverName: "veryfront-dev",
      serverVersion: "1.0.0",
      ...config,
    };

    // Set server start time for status tool
    setServerStartTime(Date.now());
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    if (this.config.stdio) {
      this.stdinReader = startStdioJsonRpc<JSONRPCRequest, JSONRPCResponse>({
        isRunning: () => this.running,
        parseRequest: (payload) => JSONRPCRequestSchema.parse(payload),
        handleRequest: (request) => this.handleRequest(request),
        isNotification: (request) => request.id === undefined,
        toParseErrorResponse: (error) => parseError(error),
        toInvalidRequestResponse: (error) => invalidRequestError(error),
        toErrorResponse: (_error, request) => internalError(request.id),
      });
    }
    if (this.config.httpPort !== undefined) this.startHTTP(this.config.httpPort);
  }

  async stop(): Promise<void> {
    this.running = false;

    this.stdinReader?.releaseLock();
    this.stdinReader = null;

    const httpServer = this.httpServer;
    const httpServePromise = this.httpServePromise;
    this.httpServer = null;
    this.httpServePromise = null;

    if (!httpServer) return;
    try {
      await this.connectionReady.catch(() => undefined);
      if (this.config.persistHttpConnection && this.boundHttpPort !== undefined) {
        await removeMcpConnection(this.boundHttpPort, this.getHttpHeaders());
      }
    } finally {
      this.httpToken = "";
      await httpServer.close();
      await httpServePromise?.catch(() => undefined);
    }
  }

  private startHTTP(port: number): void {
    this.httpToken = crypto.randomUUID() + crypto.randomUUID();
    const httpServer = createHttpServer();
    this.httpServer = httpServer;

    const handler = async (req: Request): Promise<Response> => {
      try {
        await this.connectionReady;
      } catch {
        return new Response(null, { status: 503 });
      }
      const url = new URL(req.url);

      const origin = req.headers.get("Origin");
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "Authorization, Content-Type, Accept, mcp-protocol-version, mcp-session-id",
      };
      if (
        !isTrustedLocalControlRequest(req) ||
        (origin !== null && origin !== url.origin)
      ) {
        void req.body?.cancel().catch(() => {});
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Forbidden: Origin not allowed" },
          }),
          { status: 403, headers },
        );
      }
      if (origin) headers["Access-Control-Allow-Origin"] = origin;
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
      if (req.headers.get("Authorization") !== `Bearer ${this.httpToken}`) {
        void req.body?.cancel().catch(() => {});
        return new Response(JSON.stringify({ error: "Client session required" }), {
          status: 401,
          headers,
        });
      }
      if (
        req.method === "POST" &&
        req.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json"
      ) {
        void req.body?.cancel().catch(() => {});
        return new Response(JSON.stringify({ error: "JSON content required" }), {
          status: 415,
          headers,
        });
      }

      if (url.pathname !== "/mcp") {
        return new Response(JSON.stringify({ error: "Not found. MCP endpoint is at /mcp" }), {
          status: 404,
          headers,
        });
      }

      if (req.method !== "POST") {
        return new Response(JSON.stringify({ error: "Method not allowed" }), {
          status: 405,
          headers,
        });
      }

      const contentLength = req.headers.get("content-length");
      if (contentLength && Number(contentLength) > 1_048_576) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Request body too large" },
          }),
          { status: 413, headers },
        );
      }

      let bodyText: string;
      try {
        bodyText = await readBodyWithLimit(req, 1_048_576);
      } catch (e) {
        if (isRequestBodyTooLargeError(e)) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Request body too large" },
            }),
            { status: 413, headers },
          );
        }
        return new Response(JSON.stringify(invalidRequestError(e)), {
          status: 400,
          headers,
        });
      }

      let payload: unknown;
      try {
        payload = JSON.parse(bodyText);
      } catch (error) {
        return new Response(JSON.stringify(parseError(error)), { status: 400, headers });
      }

      let body: JSONRPCRequest;
      try {
        body = JSONRPCRequestSchema.parse(payload);
      } catch (error) {
        return new Response(JSON.stringify(invalidRequestError(error)), {
          status: 400,
          headers,
        });
      }

      try {
        const response = await this.handleRequest(body);
        if (body.id === undefined) return new Response(null, { status: 202, headers });
        return new Response(JSON.stringify(response), { headers });
      } catch (_error) {
        if (body.id === undefined) return new Response(null, { status: 202, headers });
        return new Response(JSON.stringify(internalError(body.id)), {
          status: 500,
          headers,
        });
      }
    };

    const servePromise = httpServer.serve(handler, {
      port,
      hostname: "127.0.0.1",
      onListen: (address) => {
        this.boundHttpPort = address.port;
        this.connectionReady = this.config.persistHttpConnection
          ? saveMcpConnection(address.port, this.getHttpHeaders())
          : Promise.resolve();
        void this.connectionReady.then(() => {
          if (this.running) this.config.onHttpListen?.(address);
        }).catch(() => {
          cliLogger.warn("Veryfront could not save local MCP connection settings.");
          void httpServer.close();
        });
      },
    });
    this.httpServePromise = servePromise;
    void servePromise.catch(() => {
      if (!this.running) return;
      cliLogger.warn(
        `Veryfront could not start the local MCP server on port ${port}. Local MCP tools are disabled for this dev session.`,
      );
      if (this.httpServer === httpServer) {
        this.httpServer = null;
        this.httpServePromise = null;
      }
    });
  }

  private handleRequest(request: JSONRPCRequest): Promise<JSONRPCResponse> {
    const { id, method, params } = request;

    return withSpan(
      "cli.mcp.handleRequest",
      async () => {
        try {
          const result = await this.dispatchMethod(method, params);
          return successResponse(id, result);
        } catch (e) {
          return errorResponse(id, e);
        }
      },
      { "mcp.method": method },
    );
  }

  private dispatchMethod(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "initialize":
        return Promise.resolve(this.handleInitialize(params));
      case "notifications/initialized":
        return Promise.resolve({});
      case "tools/list":
        return Promise.resolve(this.handleToolsList(params));
      case "tools/call":
        return this.handleToolsCall(params);
      case "resources/list":
        return Promise.resolve(this.handleResourcesList(params));
      case "resources/templates/list":
        return Promise.resolve(this.handleResourceTemplatesList());
      case "resources/read":
        return this.handleResourcesRead(params);
      case "prompts/list":
        return Promise.resolve(this.handlePromptsList(params));
      case "prompts/get":
        return this.handlePromptsGet(params);
      default:
        return Promise.reject(new Error(`Unknown method: ${method}`));
    }
  }

  private handleInitialize(params: unknown): unknown {
    return buildInitializeResult(
      params,
      {
        name: this.config.serverName ?? "veryfront-dev",
        title: "Veryfront Dev MCP Server",
        version: this.config.serverVersion ?? "1.0.0",
        description:
          "Veryfront development server tools for real-time errors, logs, HMR, and scaffolding",
      },
      "Veryfront dev MCP server provides development tools. Use vf_get_errors to check for code errors, vf_get_logs for server logs, and vf_trigger_hmr for hot module reload.",
    );
  }

  private handleToolsList(_params?: unknown): { tools: ToolListEntry[] } {
    return {
      tools: allTools.map((tool) => {
        const inputSchema = zodToJsonSchema(tool.inputSchema) as Record<string, unknown>;
        const entry: ToolListEntry = {
          name: tool.name,
          description: tool.description,
          // Scaffold accepts two object variants; MCP requires an explicit object root.
          inputSchema: tool.name === "vf_scaffold"
            ? { ...inputSchema, type: "object" }
            : inputSchema,
        };
        if (tool.title) entry.title = tool.title;
        if (tool.annotations) entry.annotations = tool.annotations;
        return entry;
      }),
    };
  }

  private handleToolsCall(params: unknown): Promise<unknown> {
    const { name: toolName, arguments: args } = ToolsCallParamsSchema.parse(params);

    const tool = getTool(toolName);
    if (!tool) {
      throw new JsonRpcError(-32602, `Unknown tool: ${toolName}`);
    }

    let input: unknown;
    try {
      input = tool.inputSchema.parse(args ?? {});
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new JsonRpcError(-32602, `Invalid arguments for tool ${toolName}: ${message}`);
    }

    return withSpan(
      "cli.mcp.handleToolsCall",
      async () => {
        try {
          const result = await tool.execute(input);

          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            isError: false,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: "text", text: message }],
            isError: true,
          };
        }
      },
      { "mcp.tool.name": toolName },
    );
  }

  private handleResourceTemplatesList(): { resourceTemplates: Array<Record<string, unknown>> } {
    return { resourceTemplates: [] };
  }

  private handleResourcesList(_params?: unknown): unknown {
    return {
      resources: [
        {
          uri: "veryfront://skill",
          name: "Veryfront Skill",
          description: "How to build Veryfront apps - conventions, patterns, workflows",
          mimeType: "text/markdown",
        },
        {
          uri: "veryfront://errors",
          name: "Dev Server Errors",
          description: "Current compilation and runtime errors",
          mimeType: "application/json",
        },
        {
          uri: "veryfront://logs",
          name: "Dev Server Logs",
          description: "Recent server logs",
          mimeType: "application/json",
        },
        {
          uri: "issues://",
          name: "Project Issues",
          description: "File-based issues, tasks, and plans",
          mimeType: "application/json",
        },
        {
          uri: "veryfront://schema",
          name: "CLI Schema",
          description: "Full CLI command schema for agent discovery",
          mimeType: "application/json",
        },
        {
          uri: "veryfront://agents-md",
          name: "Root AGENTS.md",
          description: "Agent onboarding documentation",
          mimeType: "text/markdown",
        },
        {
          uri: "veryfront://config",
          name: "Runtime Config",
          description: "Non-sensitive runtime configuration",
          mimeType: "application/json",
        },
        {
          uri: "veryfront://skills",
          name: "Available Skills",
          description: "List of all available agent skills",
          mimeType: "application/json",
        },
      ],
    };
  }

  private handleResourcesRead(params: unknown): Promise<unknown> {
    const { uri } = ResourcesReadParamsSchema.parse(params);

    return withSpan(
      "cli.mcp.handleResourcesRead",
      async () => {
        if (uri === "veryfront://skill") {
          const { readCoreSkillDocument } = await import("../skills/loader.ts");
          const content = await readCoreSkillDocument("veryfront", "SKILL.md");
          if (content === undefined) throw new Error("Skill file not found");
          return { contents: [{ uri, mimeType: "text/markdown", text: content }] };
        }

        if (uri === "veryfront://errors") {
          const errors = getErrorCollector().getAll();
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(errors, null, 2),
              },
            ],
          };
        }

        if (uri === "veryfront://logs") {
          const logs = getLogBuffer().tail(100);
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(logs, null, 2),
              },
            ],
          };
        }

        if (uri === "veryfront://schema") {
          const { generateSchema } = await import("../commands/schema/command.ts");
          return {
            contents: [{
              uri,
              mimeType: "application/json",
              text: JSON.stringify(generateSchema()),
            }],
          };
        }

        if (uri === "veryfront://agents-md") {
          const content = await readTextFile("AGENTS.md").catch(() => "AGENTS.md not found");
          return {
            contents: [{ uri, mimeType: "text/markdown", text: content }],
          };
        }

        if (uri === "veryfront://config") {
          const { getEnvironmentConfig } = await import("veryfront/config");
          const config = getEnvironmentConfig();
          const safeConfig = {
            nodeEnv: config.nodeEnv,
            veryfrontEnv: config.veryfrontEnv,
            veryfrontMode: config.veryfrontMode,
            proxyMode: config.proxyMode,
            debug: config.debug,
            ci: config.ci,
            denoTesting: config.denoTesting,
            perfEnabled: config.perfEnabled,
            experimentalRsc: config.experimentalRsc,
            port: config.port,
          };
          return {
            contents: [{
              uri,
              mimeType: "application/json",
              text: JSON.stringify(safeConfig, null, 2),
            }],
          };
        }

        if (uri === "veryfront://skills") {
          const { listCoreSkills } = await import("../skills/loader.ts");
          const skills = await listCoreSkills();
          const data = skills.map((s) => ({
            name: s.metadata.name,
            description: s.metadata.description,
            allowedTools: s.metadata.allowedTools,
          }));
          return {
            contents: [{
              uri,
              mimeType: "application/json",
              text: JSON.stringify(data, null, 2),
            }],
          };
        }

        if (!uri.startsWith("issues://")) throw new Error(`Unknown resource: ${uri}`);

        const manager = createIssuesManager(cwd());

        if (uri === "issues://") {
          const result = await manager.list({ state: "open" });
          return {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(result, null, 2),
              },
            ],
          };
        }

        const id = uri.slice("issues://".length);
        const issue = await manager.get(id);
        if (!issue) throw new Error(`Issue not found: ${id}`);

        return {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify(issue, null, 2),
            },
          ],
        };
      },
      { "mcp.resource.uri": uri },
    );
  }

  private handlePromptsList(_params?: unknown): unknown {
    return {
      prompts: [
        {
          name: "veryfront",
          description:
            "Work with Veryfront - which docs page to read and the rules that always hold",
          arguments: [],
        },
        {
          name: "veryfront-integrations",
          description: "Call a provider tool through a connected account, and recover a broken one",
          arguments: [],
        },
        {
          name: "flywheel",
          description:
            "Development flywheel - autonomous run/observe/fix/verify cycle with browser automation",
          arguments: [],
        },
      ],
    };
  }

  private handlePromptsGet(params: unknown): Promise<unknown> {
    const { name } = PromptsGetParamsSchema.parse(params);

    return withSpan(
      "cli.mcp.handlePromptsGet",
      async () => {
        const promptDocuments: Record<string, [skill: string, path: string]> = {
          veryfront: ["veryfront", "SKILL.md"],
          "veryfront-integrations": ["veryfront", "references/INTEGRATIONS.md"],
          flywheel: ["flywheel", "SKILL.md"],
        };

        const document = promptDocuments[name];
        if (!document) throw new Error(`Unknown prompt: ${name}`);

        const { readCoreSkillDocument } = await import("../skills/loader.ts");
        const content = await readCoreSkillDocument(...document);
        if (content === undefined) throw new Error(`Failed to read prompt: ${name}`);

        return {
          description: `Veryfront skill: ${name}`,
          messages: [{ role: "user", content: { type: "text", text: content } }],
        };
      },
      { "mcp.prompt.name": name },
    );
  }
}

export function createMCPServer(config: MCPServerConfig): MCPDevServer {
  const server = new MCPDevServer(config);
  server.start();
  return server;
}

export * from "veryfront/observability";
export * from "./tools.ts";
