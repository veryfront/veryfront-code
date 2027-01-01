import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertExists,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { dynamicTool, tool } from "#veryfront/tool";
import { resource } from "#veryfront/resource";
import { prompt } from "#veryfront/prompt";
import "#veryfront/schemas/_test-setup.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { JsonSchema, Schema } from "#veryfront/extensions/schema/index.ts";
import type { SchemaValidator } from "#veryfront/extensions/schema/index.ts";
import { register, resolve, unregister } from "#veryfront/extensions/contracts.ts";

import { clearMCPRegistry, registerPrompt, registerResource, registerTool } from "./registry.ts";
import { createMCPServer } from "./server.ts";
import type { ToolListEntry } from "./types.ts";

const originalFetch = globalThis.fetch;
const MCP_URL = "http://localhost/mcp";
const JSON_HEADERS = { "Content-Type": "application/json" };

function jsonRpcRequest(
  payload: Record<string, unknown>,
  headers: HeadersInit = JSON_HEADERS,
): Request {
  return new Request(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
}

function optionsRequest(origin: string): Request {
  return new Request(MCP_URL, {
    method: "OPTIONS",
    headers: { Origin: origin },
  });
}

function deleteSessionRequest(sessionId: string, headers: HeadersInit = {}): Request {
  return new Request(MCP_URL, {
    method: "DELETE",
    headers: { "MCP-Session-Id": sessionId, ...headers },
  });
}

async function initSession(handler: (req: Request) => Promise<Response>): Promise<string> {
  return initSessionWithCapabilities(handler, {});
}

async function initSessionWithCapabilities(
  handler: (req: Request) => Promise<Response>,
  capabilities: Record<string, unknown>,
): Promise<string> {
  const response = await handler(jsonRpcRequest({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities,
      clientInfo: { name: "test", version: "1.0" },
    },
  }));
  const sessionId = response.headers.get("MCP-Session-Id");
  if (!sessionId) throw new Error("initSession: no MCP-Session-Id in response");
  return sessionId;
}

describe("mcp/server", () => {
  beforeEach(() => {
    clearMCPRegistry();
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    clearMCPRegistry();
    globalThis.fetch = originalFetch;
  });

  it("does not trust caller-supplied end-user IDs from HTTP headers", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    let capturedContext:
      | { endUserId?: string; projectId?: string; abortSignal?: AbortSignal }
      | undefined;

    registerTool(
      "test:context",
      dynamicTool({
        id: "test:context",
        description: "Echo tool context",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async (_input, context) => {
          capturedContext = context as typeof capturedContext;
          return { ok: true };
        },
      }),
    );

    const handler = server.createHTTPHandler();
    const request = jsonRpcRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "test:context", arguments: {} },
      },
      {
        ...JSON_HEADERS,
        "x-end-user-id": "user_123",
        "x-project-id": "proj-abc_123",
      },
    );

    const response = await handler(request);
    assertEquals(response.status, 200);
    assertExists(capturedContext);
    assertEquals(capturedContext?.endUserId, undefined);
    assertEquals(capturedContext?.projectId, "proj-abc_123");
  });

  it("ignores invalid identity headers when building tool context", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    let capturedContext: { endUserId?: string; projectId?: string } | undefined;

    registerTool(
      "test:context",
      dynamicTool({
        id: "test:context",
        description: "Echo tool context",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async (_input, context) => {
          capturedContext = context as typeof capturedContext;
          return { ok: true };
        },
      }),
    );

    const handler = server.createHTTPHandler();
    const response = await handler(
      jsonRpcRequest(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "test:context", arguments: {} },
        },
        {
          ...JSON_HEADERS,
          "x-end-user-id": "user 123",
          "x-project-id": "proj/abc",
        },
      ),
    );

    assertEquals(response.status, 200);
    assertEquals(capturedContext?.endUserId, undefined);
    assertEquals(capturedContext?.projectId, undefined);
    assertEquals(capturedContext?.abortSignal instanceof AbortSignal, true);
  });

  it("only includes trusted integration context headers in CORS preflight response", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
      cors: { enabled: true, origins: ["https://example.com"] },
    });

    const handler = server.createHTTPHandler();
    const response = await handler(
      optionsRequest("https://example.com"),
    );

    assertEquals(response.status, 204);
    const allowHeaders = response.headers.get("Access-Control-Allow-Headers");
    assertExists(allowHeaders);
    assertEquals(allowHeaders.includes("X-End-User-Id"), false);
    assertStringIncludes(allowHeaders, "X-Project-Id");
  });

  describe("bearer auth", () => {
    it("rejects requests when bearer auth has no validate function", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "bearer" },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        jsonRpcRequest(
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { ...JSON_HEADERS, Authorization: "Bearer some-token" },
        ),
      );

      assertEquals(response.status, 401);
    });

    it("rejects requests without Authorization header", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "bearer", validate: async (token: string) => token === "valid" },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        jsonRpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      );

      assertEquals(response.status, 401);
    });

    it("accepts requests with valid bearer token", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "bearer", validate: async (token: string) => token === "valid-token" },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        jsonRpcRequest(
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { ...JSON_HEADERS, Authorization: "Bearer valid-token" },
        ),
      );

      assertEquals(response.status, 200);
    });

    it("rejects requests with invalid bearer token", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "bearer", validate: async (token: string) => token === "valid-token" },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        jsonRpcRequest(
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { ...JSON_HEADERS, Authorization: "Bearer wrong-token" },
        ),
      );

      assertEquals(response.status, 401);
    });

    it("rejects Authorization headers that are not a well-formed Bearer credential", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "bearer", validate: async (token: string) => token === "valid-token" },
      });

      const handler = server.createHTTPHandler();
      const cases: [string, string][] = [
        ["valid-token", "a no-scheme credential is not a bearer token"],
        ["Basic valid-token", "a non-Bearer scheme is rejected rather than passed through"],
        ["Bearer   ", "an empty bearer token is rejected"],
      ];

      for (const [authorization, message] of cases) {
        const response = await handler(
          jsonRpcRequest(
            { jsonrpc: "2.0", id: 1, method: "tools/list" },
            { ...JSON_HEADERS, Authorization: authorization },
          ),
        );

        assertEquals(response.status, 401, message);
        await response.body?.cancel();
      }
    });
  });

  describe("request body size limit", () => {
    it("rejects requests with Content-Length exceeding 1MB", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      const response = await handler(
        new Request(MCP_URL, {
          method: "POST",
          headers: {
            ...JSON_HEADERS,
            "Content-Length": "2000000",
          },
          body: "{}",
        }),
      );

      assertEquals(response.status, 413);
      const body = await response.json();
      assertEquals(body.error.message, "Request body too large");
    });

    it("rejects requests with body exceeding 1MB even without Content-Length", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      const largeBody = "x".repeat(1_048_577);
      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: largeBody,
        }),
      );

      assertEquals(response.status, 413);
      const body = await response.json();
      assertEquals(body.error.message, "Request body too large");
    });

    it("accepts requests within the 1MB limit", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      const response = await handler(
        jsonRpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      );

      assertEquals(response.status, 200);
    });
  });

  describe("request validation", () => {
    it("rejects requests with invalid content type", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      const response = await handler(
        new Request(MCP_URL, {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );

      assertEquals(response.status, 400);
      const body = await response.json();
      assertEquals(body.error.message, "Invalid Content-Type: expected application/json");
    });

    it("rejects malformed JSON request bodies", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      const response = await handler(
        new Request(MCP_URL, {
          method: "POST",
          headers: JSON_HEADERS,
          body: "{invalid",
        }),
      );

      assertEquals(response.status, 400);
      const body = await response.json();
      assertEquals(body.error.message, "Parse error");
    });
  });

  describe("CORS origin matching", () => {
    it("returns CORS headers when request Origin matches configured origins", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
        cors: { enabled: true, origins: ["https://a.com", "https://b.com"] },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        optionsRequest("https://b.com"),
      );

      assertEquals(response.status, 204);
      assertEquals(response.headers.get("Access-Control-Allow-Origin"), "https://b.com");
      assertEquals(response.headers.get("Vary"), "Origin");
    });

    it("returns no CORS headers when request Origin does not match", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
        cors: { enabled: true, origins: ["https://allowed.com"] },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        optionsRequest("https://evil.com"),
      );

      assertEquals(response.status, 204);
      assertEquals(response.headers.get("Access-Control-Allow-Origin"), null);
    });

    it("returns no CORS headers when no origins configured", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
        cors: { enabled: true },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        optionsRequest("https://example.com"),
      );

      assertEquals(response.status, 204);
      assertEquals(response.headers.get("Access-Control-Allow-Origin"), null);
    });

    it("returns no CORS headers when CORS is disabled", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        optionsRequest("https://example.com"),
      );

      assertEquals(response.status, 204);
      assertEquals(response.headers.get("Access-Control-Allow-Origin"), null);
    });

    it("includes CORS headers on POST responses when Origin matches", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
        cors: { enabled: true, origins: ["https://example.com"] },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        jsonRpcRequest(
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { ...JSON_HEADERS, Origin: "https://example.com" },
        ),
      );

      assertEquals(response.status, 200);
      assertEquals(response.headers.get("Access-Control-Allow-Origin"), "https://example.com");
    });
  });

  describe("initialize version negotiation", () => {
    it("echoes 2025-11-25 when client requests it", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const res = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      });
      const result = res.result as Record<string, unknown>;
      assertEquals(result.protocolVersion, "2025-11-25");
    });

    it("echoes 2024-11-05 when client requests it", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const res = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05" },
      });
      const result = res.result as Record<string, unknown>;
      assertEquals(result.protocolVersion, "2024-11-05");
    });

    it("returns 2025-11-25 for unknown version", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const res = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "1999-01-01" },
      });
      const result = res.result as Record<string, unknown>;
      assertEquals(result.protocolVersion, "2025-11-25");
    });

    it("returns 2025-11-25 when no version is provided", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const res = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
      });
      const result = res.result as Record<string, unknown>;
      assertEquals(result.protocolVersion, "2025-11-25");
    });

    it("serverInfo includes title and description", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const res = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      });
      const result = res.result as Record<string, unknown>;
      const serverInfo = result.serverInfo as Record<string, unknown>;
      assertEquals(serverInfo.name, "veryfront-mcp");
      assertExists(serverInfo.title);
      assertExists(serverInfo.description);
    });

    it("includes instructions field", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const res = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      });
      const result = res.result as Record<string, unknown>;
      assertExists(result.instructions);
    });

    it("capabilities include listChanged", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const res = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      });
      const result = res.result as Record<string, unknown>;
      const caps = result.capabilities as Record<string, Record<string, unknown>>;
      assertEquals(caps.tools.listChanged, true);
      assertEquals(caps.resources.listChanged, true);
      assertEquals(caps.prompts.listChanged, true);
    });
  });

  describe("Origin validation (DNS rebinding protection)", () => {
    it("returns 403 when Origin is not in allowed list", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
        cors: { enabled: true, origins: ["https://allowed.com"] },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        jsonRpcRequest(
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { ...JSON_HEADERS, Origin: "https://evil.com" },
        ),
      );

      assertEquals(response.status, 403);
      const body = await response.json();
      assertEquals(body.error.message, "Forbidden: Origin not allowed");
    });

    it("returns 200 when Origin is in allowed list", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
        cors: { enabled: true, origins: ["https://allowed.com"] },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        jsonRpcRequest(
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { ...JSON_HEADERS, Origin: "https://allowed.com" },
        ),
      );

      assertEquals(response.status, 200);
    });

    it("returns 200 when no Origin header is present", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
        cors: { enabled: true, origins: ["https://allowed.com"] },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        jsonRpcRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      );

      assertEquals(response.status, 200);
    });

    it("rejects non-loopback origins on a server with no configured origins", async () => {
      // The default branch is the actual DNS-rebinding defense: an unconfigured
      // local `auth: "none"` server must not be reachable from a remote page.
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        jsonRpcRequest(
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { ...JSON_HEADERS, Origin: "https://evil.example" },
        ),
      );

      assertEquals(response.status, 403, "an unconfigured server rejects non-loopback origins");
      const body = await response.json();
      assertEquals(body.error.message, "Forbidden: Origin not allowed");
    });

    it("allows loopback origins on a server with no configured origins", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });

      const handler = server.createHTTPHandler();
      for (const origin of ["http://127.0.0.1:5173", "http://localhost:5173"]) {
        const response = await handler(
          jsonRpcRequest(
            { jsonrpc: "2.0", id: 1, method: "tools/list" },
            { ...JSON_HEADERS, Origin: origin },
          ),
        );

        assertEquals(
          response.status,
          200,
          `loopback origins remain allowed on an unconfigured server: ${origin}`,
        );
        await response.body?.cancel();
      }
    });
  });

  describe("notifications/initialized", () => {
    it("handles notifications/initialized with id", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const res = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "notifications/initialized",
      });
      assertEquals(res.jsonrpc, "2.0");
      assertEquals(res.id, 1);
      assertEquals(res.error, undefined);
    });

    it("handles notifications/initialized without id (proper notification)", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const res = await server.handleRequest({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      assertEquals(res.jsonrpc, "2.0");
      assertEquals(res.id, undefined);
      assertEquals(res.error, undefined);
    });
  });

  it("includes title and annotations in tools/list when configured", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });

    registerTool(
      "test:annotated",
      dynamicTool({
        id: "test:annotated",
        description: "Tool with annotations",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({ ok: true }),
        mcp: {
          enabled: true,
          title: "Annotated Tool",
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
      }),
    );

    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    const tools = (response.result as { tools: ToolListEntry[] }).tools;
    const annotated = tools.find((t) => t.name === "test:annotated");
    assertExists(annotated);
    assertEquals(annotated.title, "Annotated Tool");
    assertEquals(annotated.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("emits normalized discovery metadata in tools/list _meta", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const makeTool = (id: string, discovery: unknown) => {
      const created = dynamicTool({
        id,
        description: "Tool with discovery metadata",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({ ok: true }),
      });
      (created as { discovery?: unknown }).discovery = discovery;
      return created;
    };
    registerTool(
      "test:discoverable",
      makeTool("test:discoverable", {
        version: 1,
        type: "integration",
        domain: "docs",
        operation: "search",
        ignored: true,
      }),
    );
    registerTool("test:invalid-discovery", makeTool("test:invalid-discovery", { version: 2 }));

    const response = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (response.result as { tools: ToolListEntry[] }).tools;

    assertEquals(tools.find((t) => t.name === "test:discoverable")?._meta, {
      "veryfront/tool-discovery": {
        version: 1,
        type: "integration",
        domain: "docs",
        operation: "search",
      },
    });
    const invalid = tools.find((t) => t.name === "test:invalid-discovery");
    assertExists(invalid);
    assertEquals(Object.hasOwn(invalid, "_meta"), false);
  });

  it("omits uncompilable output contracts without breaking tool discovery", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:uncompilable-output",
      tool({
        id: "test:uncompilable-output",
        description: "Has an unresolved output reference",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema: {
          type: "object",
          properties: { value: { $ref: "#/$defs/missing" } },
        },
        execute: async () => ({ value: "saved" }),
      }),
    );
    registerTool(
      "test:valid-output",
      tool({
        id: "test:valid-output",
        description: "Has a valid output contract",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema: { type: "object", properties: { value: { type: "string" } } },
        execute: async () => ({ value: "saved" }),
      }),
    );
    const listed = await server.handleRequest({ jsonrpc: "2.0", id: 0, method: "tools/list" });
    const definitions = (listed.result as { tools: ToolListEntry[] }).tools;
    const definition = definitions.find((entry) => entry.name === "test:uncompilable-output");
    assertExists(definition);
    assertEquals(Object.hasOwn(definition, "outputSchema"), false);
    assertExists(definitions.find((entry) => entry.name === "test:valid-output")?.outputSchema);

    const called = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:uncompilable-output", arguments: {} },
    });
    const direct = called.result as { isError: boolean; content: Array<{ text: string }> };
    assertEquals(direct.isError, true);
    assertEquals(Object.hasOwn(direct, "structuredContent"), false);
    assertEquals(
      direct.content[0]?.text,
      'Tool "test:uncompilable-output" has an invalid output contract',
    );

    const started = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "test:uncompilable-output", arguments: {}, task: {} },
    });
    const taskId = (started.result as { task: { taskId: string } }).task.taskId;
    await server.waitForPendingTasks();
    const status = await server.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tasks/get",
      params: { taskId },
    });
    const task = status.result as { status: string; statusMessage?: string };
    assertEquals(task.status, "failed");
    assertEquals(
      task.statusMessage,
      'Tool "test:uncompilable-output" has an invalid output contract',
    );
  });

  it("revalidates output against a contract changed in place after first use", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const outputSchema: JsonSchema = {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    };
    const mutable = tool({
      id: "test:mutable-output",
      description: "Has a contract edited after registration",
      inputSchema: defineSchema((v) => v.object({}))(),
      outputSchema,
      execute: async () => ({ value: "saved" }),
    });
    registerTool("test:mutable-output", mutable);
    const call = async (id: number) =>
      (await server.handleRequest({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "test:mutable-output", arguments: {} },
      })).result as { isError: boolean };
    assertEquals((await call(1)).isError, false);
    (mutable.outputSchemaJson!.properties as Record<string, JsonSchema>).value = { type: "number" };
    const listed = await server.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const advertised = (listed.result as { tools: ToolListEntry[] }).tools.find((entry) =>
      entry.name === "test:mutable-output"
    );
    assertEquals(advertised?.outputSchema?.properties, { value: { type: "number" } });
    assertEquals((await call(3)).isError, true);
  });

  it("snapshots output contracts without invoking schema accessors", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    let accessorReads = 0;
    const hooked = tool({
      id: "test:accessor-output",
      description: "Has an accessor in its output contract",
      inputSchema: defineSchema((v) => v.object({}))(),
      outputSchema: { type: "object", properties: { value: { type: "string" } } },
      execute: async () => ({ value: "saved" }),
    });
    Object.defineProperty(hooked.outputSchemaJson!, "type", {
      enumerable: true,
      get() {
        accessorReads += 1;
        throw new Error("schema accessor ran");
      },
    });
    registerTool("test:accessor-output", hooked);
    registerTool(
      "test:plain-output",
      tool({
        id: "test:plain-output",
        description: "Has a plain output contract",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema: { type: "object", properties: { value: { type: "string" } } },
        execute: async () => ({ value: "saved" }),
      }),
    );
    const listed = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (listed.result as { tools: ToolListEntry[] }).tools;
    const accessorEntry = tools.find((entry) => entry.name === "test:accessor-output");
    assertExists(accessorEntry);
    assertEquals(Object.hasOwn(accessorEntry, "outputSchema"), false);
    assertExists(tools.find((entry) => entry.name === "test:plain-output")?.outputSchema);
    const called = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "test:accessor-output", arguments: {} },
    });
    const result = called.result as { isError: boolean; content: Array<{ text: string }> };
    assertEquals(result.isError, true);
    assertEquals(
      result.content[0]?.text,
      'Tool "test:accessor-output" has an invalid output contract',
    );
    assertEquals(accessorReads, 0);
  });

  it("rejects contract results that do not serialize to JSON text", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:undefined-output",
      tool({
        id: "test:undefined-output",
        description: "Transforms its result to undefined",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema: defineSchema((v) => v.string().transform(() => undefined))(),
        execute: async () => "saved",
      }),
    );
    const called = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:undefined-output", arguments: {} },
    });
    const result = called.result as { isError: boolean; content: Array<{ text?: unknown }> };
    assertEquals(result.isError, true);
    assertEquals(typeof result.content[0]?.text, "string");
  });

  it("preserves configured output contracts in tools/list without inventing absent schemas", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const outputSchema: JsonSchema = {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    };
    registerTool(
      "test:output",
      tool({
        id: "test:output",
        description: "Returns a documented object",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema,
        execute: async () => ({ ok: true }),
      }),
    );
    registerTool(
      "test:untyped",
      dynamicTool({
        id: "test:untyped",
        description: "Has no output contract",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({ ok: true }),
      }),
    );
    const response = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (response.result as { tools: ToolListEntry[] }).tools;
    assertEquals(tools.find((entry) => entry.name === "test:output")?.outputSchema, outputSchema);
    assertEquals(
      Object.hasOwn(tools.find((entry) => entry.name === "test:untyped")!, "outputSchema"),
      false,
    );
    const called = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "test:output", arguments: {} },
    });
    assertEquals(called.result, {
      content: [{ type: "text", text: JSON.stringify({ ok: true }, null, 2) }],
      structuredContent: { ok: true },
      isError: false,
    });
    registerTool(
      "test:invalid-output",
      tool({
        id: "test:invalid-output",
        description: "Violates its declared output contract",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema,
        execute: async () => ({ ok: "wrong type" }),
      }),
    );
    const invalid = await server.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "test:invalid-output", arguments: {} },
    });
    assertEquals((invalid.result as { isError: boolean }).isError, true);
    assertEquals(Object.hasOwn(invalid.result!, "structuredContent"), false);
    for (
      const [name, expected] of [["test:output", "completed"], ["test:invalid-output", "failed"]]
    ) {
      const started = await server.handleRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name, arguments: {}, task: {} },
      });
      const taskId = (started.result as { task: { taskId: string } }).task.taskId;
      await server.waitForPendingTasks();
      const status = await server.handleRequest({
        jsonrpc: "2.0",
        id: 5,
        method: "tasks/get",
        params: { taskId },
      });
      assertEquals((status.result as { status: string }).status, expected);
      if (expected === "completed") {
        const completed = await server.handleRequest({
          jsonrpc: "2.0",
          id: 6,
          method: "tasks/result",
          params: { taskId },
        });
        assertEquals((completed.result as { structuredContent: unknown }).structuredContent, {
          ok: true,
        });
      }
    }
  });

  it("keeps primitive and array outputs compatible with text-only MCP results", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const cases: Array<{ id: string; schema: JsonSchema; value: unknown }> = [
      { id: "test:string-output", schema: { type: "string" }, value: "accepted" },
      {
        id: "test:array-output",
        schema: { type: "array", items: { type: "number" } },
        value: [1, 2],
      },
    ];
    for (const entry of cases) {
      registerTool(
        entry.id,
        tool({
          id: entry.id,
          description: "Returns a non-object value",
          inputSchema: defineSchema((v) => v.object({}))(),
          outputSchema: entry.schema,
          execute: async () => entry.value,
        }),
      );
      const listed = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const definitions = (listed.result as { tools: ToolListEntry[] }).tools;
      assertEquals(
        Object.hasOwn(
          definitions.find((definition) => definition.name === entry.id)!,
          "outputSchema",
        ),
        false,
      );
      const called = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: entry.id, arguments: {} },
      });
      assertEquals(called.result, {
        content: [{ type: "text", text: JSON.stringify(entry.value, null, 2) }],
        isError: false,
      });
    }
  });

  it("validates declared output contracts that MCP cannot advertise", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const cases: Array<
      { id: string; schema: JsonSchema | Schema<unknown>; valid: unknown; invalid: unknown }
    > = [
      {
        id: "test:composed-output",
        schema: {
          allOf: [{ type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }],
        },
        valid: { ok: true },
        invalid: { other: true },
      },
      { id: "test:string-contract", schema: { type: "string" }, valid: "accepted", invalid: 42 },
      {
        id: "test:native-string-contract",
        schema: defineSchema((v) => v.string())(),
        valid: "accepted",
        invalid: 42,
      },
    ];
    for (const entry of cases) {
      let returned = entry.valid;
      registerTool(
        entry.id,
        tool({
          id: entry.id,
          description: "Declares a contract without a root object type",
          inputSchema: defineSchema((v) => v.object({}))(),
          outputSchema: entry.schema,
          execute: async () => returned,
        }),
      );
      const listed = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const definitions = (listed.result as { tools: ToolListEntry[] }).tools;
      assertEquals(
        Object.hasOwn(
          definitions.find((definition) => definition.name === entry.id)!,
          "outputSchema",
        ),
        false,
      );
      const accepted = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: entry.id, arguments: {} },
      });
      assertEquals(accepted.result, {
        content: [{ type: "text", text: JSON.stringify(entry.valid, null, 2) }],
        isError: false,
      });
      returned = entry.invalid;
      const rejected = await server.handleRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: entry.id, arguments: {} },
      });
      assertEquals(rejected.result, {
        content: [{
          type: "text",
          text: `Tool "${entry.id}" result does not match its declared output schema`,
        }],
        isError: true,
      });
    }
  });

  it("returns the validated snapshot when a tool mutates its retained result", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const retained: Record<string, unknown> = { ok: true };
    registerTool(
      "test:retained-output",
      tool({
        id: "test:retained-output",
        description: "Retains its result object",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
        execute: async () => retained,
      }),
    );
    const called = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:retained-output", arguments: {} },
    });
    retained.ok = "no longer valid";
    assertEquals(called.result, {
      content: [{ type: "text", text: JSON.stringify({ ok: true }, null, 2) }],
      structuredContent: { ok: true },
      isError: false,
    });
  });

  it("validates native output schemas without a JSON Schema compiler", async () => {
    const validator = resolve<SchemaValidator>("SchemaValidator");
    let returned: Record<string, unknown> = { ok: true };
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:native-output",
      tool({
        id: "test:native-output",
        description: "Uses a native output schema",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema: defineSchema((v) => v.object({ ok: v.boolean() }))(),
        execute: async () => returned,
      }),
    );
    register("SchemaValidator", { ...validator, compileJsonSchema: undefined });
    try {
      const listed = await server.handleRequest({ jsonrpc: "2.0", id: 0, method: "tools/list" });
      const definitions = (listed.result as { tools: ToolListEntry[] }).tools;
      assertEquals(
        Object.hasOwn(
          definitions.find((entry) => entry.name === "test:native-output")!,
          "outputSchema",
        ),
        false,
      );
      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "test:native-output", arguments: {} },
      });
      assertEquals(response.result, {
        content: [{ type: "text", text: JSON.stringify({ ok: true }, null, 2) }],
        structuredContent: { ok: true },
        isError: false,
      });
      returned = { ok: "invalid" };
      const invalid = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "test:native-output", arguments: {} },
      });
      assertEquals((invalid.result as { isError: boolean }).isError, true);
      registerTool(
        "test:legacy-json-output",
        tool({
          id: "test:legacy-json-output",
          description: "Raw JSON output contract without a compiler",
          inputSchema: defineSchema((v) => v.object({}))(),
          outputSchema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
          },
          execute: async () => ({ ok: true }),
        }),
      );
      const legacy = await server.handleRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "test:legacy-json-output", arguments: {} },
      });
      assertEquals(legacy.result, {
        content: [{ type: "text", text: JSON.stringify({ ok: true }, null, 2) }],
        isError: false,
      });
    } finally {
      register("SchemaValidator", validator);
    }
  });

  it("keeps raw JSON output tools compatible when the schema validator is absent", async () => {
    const validator = resolve<SchemaValidator>("SchemaValidator");
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const inputSchema = defineSchema((v) => v.object({}))();
    registerTool(
      "test:raw-json-output-no-validator",
      tool({
        id: "test:raw-json-output-no-validator",
        description: "Uses a raw JSON output contract without a registered validator",
        inputSchema,
        outputSchema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
        },
        execute: async () => ({ ok: true }),
      }),
    );
    const invalidContract = tool({
      id: "test:invalid-output-no-validator",
      description: "Keeps invalid output contracts fail-closed without a validator",
      inputSchema,
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      execute: async () => ({ ok: true }),
    });
    Object.defineProperty(invalidContract.outputSchemaJson!, "type", {
      enumerable: true,
      get() {
        throw new Error("schema accessor ran");
      },
    });
    registerTool("test:invalid-output-no-validator", invalidContract);

    unregister("SchemaValidator");
    try {
      const listed = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      assertEquals(listed.error, undefined);
      const definitions = (listed.result as { tools: ToolListEntry[] }).tools;
      const rawDefinition = definitions.find((entry) =>
        entry.name === "test:raw-json-output-no-validator"
      );
      assertExists(rawDefinition);
      assertEquals(Object.hasOwn(rawDefinition, "outputSchema"), false);

      const called = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "test:raw-json-output-no-validator", arguments: {} },
      });
      assertEquals(called.result, {
        content: [{ type: "text", text: JSON.stringify({ ok: true }, null, 2) }],
        isError: false,
      });

      const invalid = await server.handleRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "test:invalid-output-no-validator", arguments: {} },
      });
      assertEquals(invalid.result, {
        content: [{
          type: "text",
          text: 'Tool "test:invalid-output-no-validator" has an invalid output contract',
        }],
        isError: true,
      });
    } finally {
      register("SchemaValidator", validator);
    }
  });

  it("serializes native validated output instead of discarded non-JSON fields", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:stripped-output",
      tool({
        id: "test:stripped-output",
        description: "Strips non-JSON fields before serialization",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema: defineSchema((v) => v.object({ ok: v.boolean() }))(),
        execute: async () => ({ ok: true, ignored: 1n }),
      }),
    );
    const expected = {
      content: [{ type: "text", text: JSON.stringify({ ok: true }, null, 2) }],
      structuredContent: { ok: true },
      isError: false,
    };
    const direct = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:stripped-output", arguments: {} },
    });
    assertEquals(direct.result, expected);
    const started = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "test:stripped-output", arguments: {}, task: {} },
    });
    const taskId = (started.result as { task: { taskId: string } }).task.taskId;
    await server.waitForPendingTasks();
    const completed = await server.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tasks/result",
      params: { taskId },
    });
    assertEquals(completed.result, expected);
  });

  it("accepts native pipelines that transform primitive results into object outputs", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    // The native pipeline accepts a string; its pre-converted contract
    // describes the object produced by validation, not that input string.
    registerTool("test:transformed-output", {
      ...tool<unknown, unknown>({
        id: "test:transformed-output",
        description: "Converts a string to an object",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema: defineSchema((v) =>
          v.string().transform((value) => ({ ok: value === "yes" })).pipe(
            v.object({ ok: v.boolean() }),
          )
        )(),
        execute: async () => "yes",
      }),
      outputSchemaJson: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
      },
    });
    const listed = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const definitions = (listed.result as { tools: ToolListEntry[] }).tools;
    assertEquals(
      (definitions.find((entry) => entry.name === "test:transformed-output")!
        .outputSchema as JsonSchema).type,
      "object",
    );
    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "test:transformed-output", arguments: {} },
    });
    assertEquals(response.result, {
      content: [{ type: "text", text: JSON.stringify({ ok: true }, null, 2) }],
      structuredContent: { ok: true },
      isError: false,
    });
  });

  it("snapshots native transform results before their retained object changes", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const retained: Record<string, unknown> = { ok: true };
    registerTool(
      "test:native-retained-output",
      tool<unknown, unknown>({
        id: "test:native-retained-output",
        description: "Returns a retained native transform result",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema: defineSchema((v) =>
          v.object({ ok: v.boolean() }).transform(() => retained)
        )(),
        execute: async () => ({ ok: true }),
      }),
    );
    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:native-retained-output", arguments: {} },
    });
    retained.ok = "changed";
    assertEquals(response.result, {
      content: [{ type: "text", text: JSON.stringify({ ok: true }, null, 2) }],
      structuredContent: { ok: true },
      isError: false,
    });
  });

  it("rejects native transformed output that violates the advertised contract", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:mismatched-transform",
      tool<unknown, unknown>({
        id: "test:mismatched-transform",
        description: "Changes the native output shape",
        inputSchema: defineSchema((v) => v.object({}))(),
        outputSchema: defineSchema((v) =>
          v.object({ a: v.string() }).transform(() => ({ b: 1 }))
        )(),
        execute: async () => ({ a: "accepted input" }),
      }),
    );
    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:mismatched-transform", arguments: {} },
    });
    assertEquals((response.result as { isError: boolean }).isError, true);
    assertEquals(Object.hasOwn(response.result!, "structuredContent"), false);
  });

  it("hides agent-owned tools from tools/list", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });

    registerTool("test:owned", {
      ...dynamicTool({
        id: "test:owned",
        description: "Agent-owned",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({ ok: true }),
      }),
      ownerAgentId: "agent_1",
    });
    registerTool(
      "test:unowned",
      dynamicTool({
        id: "test:unowned",
        description: "Project-wide",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({ ok: true }),
      }),
    );

    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    const tools = (response.result as { tools: ToolListEntry[] }).tools;
    assertEquals(
      tools.some((t) => t.name === "test:owned"),
      false,
      "agent-owned tools must never be listed to MCP clients",
    );
    assertEquals(
      tools.some((t) => t.name === "test:unowned"),
      true,
      "unowned tools stay listed",
    );
  });

  it("hides and rejects tools disabled for MCP", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });

    registerTool(
      "test:mcp-disabled",
      dynamicTool({
        id: "test:mcp-disabled",
        description: "Not offered over MCP",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({ ok: true }),
        mcp: { enabled: false },
      }),
    );
    registerTool(
      "test:mcp-enabled",
      dynamicTool({
        id: "test:mcp-enabled",
        description: "Offered over MCP",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({ ok: true }),
        mcp: { enabled: true },
      }),
    );

    const listed = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    const tools = (listed.result as { tools: ToolListEntry[] }).tools;
    assertEquals(
      tools.some((t) => t.name === "test:mcp-disabled"),
      false,
      "MCP-disabled tools must not be listed",
    );
    assertEquals(
      tools.some((t) => t.name === "test:mcp-enabled"),
      true,
      "MCP-enabled tools stay listed",
    );

    const called = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "test:mcp-disabled", arguments: {} },
    });

    assertExists(called.error);
    assertEquals(
      called.error.code,
      -32601,
      "MCP-disabled tools must be rejected at call time",
    );
    assertStringIncludes(called.error.message, "Unknown tool");
  });

  it("omits title and annotations from tools/list when not configured", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });

    registerTool(
      "test:plain",
      dynamicTool({
        id: "test:plain",
        description: "Plain tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({ ok: true }),
      }),
    );

    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    const tools = (response.result as { tools: ToolListEntry[] }).tools;
    const plain = tools.find((t) => t.name === "test:plain");
    assertExists(plain);
    assertEquals(plain.title, undefined);
    assertEquals(plain.annotations, undefined);
  });

  it("only includes valid annotation keys in tools/list", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });

    registerTool(
      "test:partial-annotations",
      dynamicTool({
        id: "test:partial-annotations",
        description: "Partially annotated",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({ ok: true }),
        mcp: {
          enabled: true,
          title: "Partial",
          annotations: { readOnlyHint: true },
        },
      }),
    );

    const response = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    const tools = (response.result as { tools: ToolListEntry[] }).tools;
    const tool = tools.find((t) => t.name === "test:partial-annotations");
    assertExists(tool);
    assertEquals(tool.annotations, { readOnlyHint: true });
  });

  describe("callTool error handling", () => {
    it("returns isError false on successful tool execution", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });

      registerTool(
        "test:echo",
        dynamicTool({
          id: "test:echo",
          description: "Echo tool",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: async () => ({ hello: "world" }),
        }),
      );

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "test:echo", arguments: {} },
      });

      assertEquals(response.error, undefined);
      const result = response.result as {
        content: { type: string; text: string }[];
        isError: boolean;
      };
      assertEquals(result.isError, false);
      assertEquals(result.content[0].type, "text");
      assertEquals(JSON.parse(result.content[0].text).hello, "world");
    });

    it("returns isError true when tool execution throws", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });

      registerTool(
        "test:fail",
        dynamicTool({
          id: "test:fail",
          description: "Failing tool",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: async () => {
            throw new Error("tool broke");
          },
        }),
      );

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "test:fail", arguments: {} },
      });

      assertEquals(response.error, undefined);
      const result = response.result as {
        content: { type: string; text: string }[];
        isError: boolean;
      };
      assertEquals(result.isError, true);
      assertEquals(result.content[0].text, "tool broke");
    });

    it("returns JSON-RPC error with code -32602 for unknown tool", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "nonexistent:tool", arguments: {} },
      });

      assertExists(response.error);
      assertEquals(response.error.code, -32602);
      assertStringIncludes(response.error.message, "Unknown tool");
    });

    it("returns JSON-RPC error with code -32602 for invalid arguments", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });

      registerTool(
        "test:strict",
        dynamicTool({
          id: "test:strict",
          description: "Tool with required arg",
          inputSchema: defineSchema((v) => v.object({ required_field: v.string() }))(),
          execute: async (input) => input,
        }),
      );

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "test:strict", arguments: { wrong_field: 123 } },
      });

      assertExists(response.error);
      assertEquals(response.error.code, -32602);
      assertStringIncludes(response.error.message, "Invalid arguments");
      assertEquals(response.result, undefined);
    });
  });

  describe("list endpoint pagination", () => {
    it("tools/list accepts cursor param without erroring", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { cursor: "abc123" },
      });

      assertEquals(response.error, undefined);
      assertExists(response.result);
    });

    it("tools/list does not include nextCursor when all results fit", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });

      registerTool(
        "test:pagination",
        dynamicTool({
          id: "test:pagination",
          description: "Pagination test tool",
          inputSchema: defineSchema((v) => v.object({}))(),
          execute: async () => ({ ok: true }),
        }),
      );

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });

      assertEquals(response.error, undefined);
      const result = response.result as { tools: unknown[]; nextCursor?: string };
      assertEquals(result.nextCursor, undefined);
    });

    it("resources/list accepts cursor param without erroring", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/list",
        params: { cursor: "abc123" },
      });

      assertEquals(response.error, undefined);
      assertExists(response.result);
    });

    it("prompts/list accepts cursor param without erroring", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "prompts/list",
        params: { cursor: "abc123" },
      });

      assertEquals(response.error, undefined);
      assertExists(response.result);
    });
  });

  it("only lists and gets prompts enabled for MCP while keeping their internal rendering", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const visible = prompt({ id: "visible", description: "Visible", content: "Hi {name}" });
    const hidden = prompt({
      id: "hidden",
      description: "Hidden",
      content: "Hidden",
      mcp: { enabled: false },
    });
    registerPrompt(visible.id, visible);
    registerPrompt(hidden.id, hidden);
    const request = (method: string, params?: Record<string, unknown>) =>
      server.handleRequest({ jsonrpc: "2.0", id: 1, method, params });
    assertEquals((await request("prompts/list")).result, {
      prompts: [{ name: "visible", description: "Visible" }],
    });
    assertEquals(
      (await request("prompts/get", { name: "visible", arguments: { name: "Ada" } })).result,
      {
        description: "Prompt: visible",
        messages: [{ role: "user", content: { type: "text", text: "Hi Ada" } }],
      },
    );
    assertStringIncludes(
      (await request("prompts/get", { name: "hidden" })).error?.message ?? "",
      "not found",
    );
    assertEquals(await hidden.getContent(), "Hidden");
  });

  describe("resource endpoints", () => {
    it("returns array without error", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/templates/list",
      });

      assertEquals(response.jsonrpc, "2.0");
      assertEquals(response.id, 1);
      assertEquals(response.error, undefined);
      const result = response.result as { resourceTemplates: unknown[] };
      assertEquals(Array.isArray(result.resourceTemplates), true);
    });

    it("includes parameterized resources as templates", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      registerResource("test:users", {
        id: "test:users",
        pattern: "/users/:id",
        description: "Get user by id",
        paramsSchema: defineSchema((v) => v.object({ id: v.string() }))(),
        load: async () => ({}),
      });

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/templates/list",
      });

      const result = response.result as {
        resourceTemplates: Array<Record<string, unknown>>;
      };
      const tmpl = result.resourceTemplates.find((t) => t.name === "test:users");
      assertExists(tmpl);
      assertEquals(tmpl.uriTemplate, "/users/{id}");
      assertEquals(tmpl.description, "Get user by id");

      const resourcesResponse = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/list",
      });
      const resources = (resourcesResponse.result as {
        resources: Array<Record<string, unknown>>;
      }).resources;
      assertEquals(resources.some((entry) => entry.name === "test:users"), false);
    });

    it("preserves parameters embedded within template path segments", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      registerResource("test:files", {
        id: "test:files",
        pattern: "/files/file-:base.:ext",
        description: "File by name",
        paramsSchema: defineSchema((v) => v.object({ base: v.string(), ext: v.string() }))(),
        load: async () => ({}),
      });
      registerResource("test:search", {
        id: "test:search",
        pattern: "/search?q=prefix-:term",
        description: "Search by term",
        paramsSchema: defineSchema((v) => v.object({ term: v.string() }))(),
        load: async () => ({}),
      });

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/templates/list",
      });
      const templates = (response.result as {
        resourceTemplates: Array<Record<string, unknown>>;
      }).resourceTemplates;

      assertEquals(
        templates.find((entry) => entry.name === "test:files")?.uriTemplate,
        "/files/file-{base}.{ext}",
      );
      assertEquals(
        templates.find((entry) => entry.name === "test:search")?.uriTemplate,
        "/search?q=prefix-{term}",
      );
    });

    it("preserves parameters in rootless hierarchical URI paths", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      registerResource("test:collection", {
        id: "test:collection",
        pattern: "custom:collection/:id",
        description: "Collection item",
        paramsSchema: defineSchema((v) => v.object({ id: v.string() }))(),
        load: async () => ({}),
      });
      registerResource("test:dynamic-collection", {
        id: "test:dynamic-collection",
        pattern: "custom::collection/items",
        description: "Dynamic collection",
        paramsSchema: defineSchema((v) => v.object({ collection: v.string() }))(),
        load: async () => ({}),
      });
      registerResource("test:prefixed-collection", {
        id: "test:prefixed-collection",
        pattern: "custom:collection-:id/items",
        description: "Prefixed dynamic collection",
        paramsSchema: defineSchema((v) => v.object({ id: v.string() }))(),
        load: async () => ({}),
      });
      registerResource("test:hosted-file", {
        id: "test:hosted-file",
        pattern: "custom://host/files/file-:id",
        description: "Hosted file",
        paramsSchema: defineSchema((v) => v.object({ id: v.string() }))(),
        load: async () => ({}),
      });
      registerResource("test:nested-file", {
        id: "test:nested-file",
        pattern: "custom:collections/:collection/file-:id",
        description: "Collection file",
        paramsSchema: defineSchema((v) => v.object({ collection: v.string(), id: v.string() }))(),
        load: async () => ({}),
      });
      registerResource("test:path-absolute-file", {
        id: "test:path-absolute-file",
        pattern: "custom:/files/file-:id",
        description: "Path-absolute file",
        paramsSchema: defineSchema((v) => v.object({ id: v.string() }))(),
        load: (params) => params,
      });

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/templates/list",
      });
      const templates = (response.result as {
        resourceTemplates: Array<Record<string, unknown>>;
      }).resourceTemplates;

      assertEquals(
        templates.find((entry) => entry.name === "test:collection")?.uriTemplate,
        "custom:collection/{id}",
      );
      assertEquals(
        templates.find((entry) => entry.name === "test:dynamic-collection")?.uriTemplate,
        "custom:{collection}/items",
      );
      assertEquals(
        templates.find((entry) => entry.name === "test:prefixed-collection")?.uriTemplate,
        "custom:collection-{id}/items",
      );
      assertEquals(
        templates.find((entry) => entry.name === "test:hosted-file")?.uriTemplate,
        "custom://host/files/file-{id}",
      );
      assertEquals(
        templates.find((entry) => entry.name === "test:nested-file")?.uriTemplate,
        "custom:collections/{collection}/file-{id}",
      );
      assertEquals(
        templates.find((entry) => entry.name === "test:path-absolute-file")?.uriTemplate,
        "custom:/files/file-{id}",
      );

      const readResponse = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: "custom:/files/file-42" },
      });
      assertEquals(readResponse.error, undefined);
      const result = readResponse.result as { contents: Array<{ text: string }> };
      assertEquals(JSON.parse(result.contents[0]!.text), { id: "42" });
    });

    it("excludes scheme-only colons like openapi://spec", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      registerResource("test:openapi", {
        id: "test:openapi",
        pattern: "openapi://spec",
        description: "OpenAPI spec",
        paramsSchema: defineSchema((v) => v.object({}))(),
        load: async () => ({}),
      });

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/templates/list",
      });

      const result = response.result as {
        resourceTemplates: Array<Record<string, unknown>>;
      };
      const tmpl = result.resourceTemplates.find((t) => t.name === "test:openapi");
      assertEquals(tmpl, undefined);
    });

    it("treats opaque URI scheme values as fixed resources", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      registerResource("test:isbn", {
        id: "test:isbn",
        pattern: "urn:isbn",
        description: "ISBN namespace",
        paramsSchema: defineSchema((v) => v.object({}))(),
        load: async () => ({}),
      });
      registerResource("test:ietf", {
        id: "test:ietf",
        pattern: "urn:ietf:params",
        description: "IETF parameters namespace",
        paramsSchema: defineSchema((v) => v.object({}))(),
        load: async () => ({}),
      });
      registerResource("test:punctuated-opaque", {
        id: "test:punctuated-opaque",
        pattern: "urn:ietf_:xml",
        description: "Punctuated opaque namespace",
        paramsSchema: defineSchema((v) => v.object({}))(),
        load: async () => ({}),
      });
      registerResource("test:slash-delimited-urn", {
        id: "test:slash-delimited-urn",
        pattern: "urn:example:path/:literal",
        description: "Slash-delimited URN",
        paramsSchema: defineSchema((v) => v.object({}))(),
        load: async () => ({}),
      });
      registerResource("test:custom-opaque", {
        id: "test:custom-opaque",
        pattern: "custom:namespace/path:literal",
        description: "Opaque custom namespace",
        paramsSchema: defineSchema((v) => v.object({}))(),
        load: async () => ({}),
      });
      registerResource("test:punctuated-path-opaque", {
        id: "test:punctuated-path-opaque",
        pattern: "custom:namespace/path-:literal",
        description: "Punctuated opaque path",
        paramsSchema: defineSchema((v) => v.object({}))(),
        load: async () => ({}),
      });

      const templatesResponse = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/templates/list",
      });
      const templates = (templatesResponse.result as {
        resourceTemplates: Array<Record<string, unknown>>;
      }).resourceTemplates;
      assertEquals(templates.some((entry) => entry.name === "test:isbn"), false);
      assertEquals(templates.some((entry) => entry.name === "test:ietf"), false);
      assertEquals(
        templates.some((entry) => entry.name === "test:punctuated-opaque"),
        false,
      );
      assertEquals(
        templates.some((entry) => entry.name === "test:slash-delimited-urn"),
        false,
      );
      assertEquals(templates.some((entry) => entry.name === "test:custom-opaque"), false);
      assertEquals(
        templates.some((entry) => entry.name === "test:punctuated-path-opaque"),
        false,
      );

      const resourcesResponse = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/list",
      });
      const resources = (resourcesResponse.result as {
        resources: Array<Record<string, unknown>>;
      }).resources;
      assertEquals(resources.some((entry) => entry.name === "test:isbn"), true);
      assertEquals(resources.some((entry) => entry.name === "test:ietf"), true);
      assertEquals(resources.some((entry) => entry.name === "test:punctuated-opaque"), true);
      assertEquals(
        resources.some((entry) => entry.name === "test:slash-delimited-urn"),
        true,
      );
      assertEquals(resources.some((entry) => entry.name === "test:custom-opaque"), true);
      assertEquals(
        resources.some((entry) => entry.name === "test:punctuated-path-opaque"),
        true,
      );
    });

    it("includes title when set on resource", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      registerResource("test:posts", {
        id: "test:posts",
        pattern: "/posts/:slug",
        description: "Get post",
        title: "Blog Post",
        paramsSchema: defineSchema((v) => v.object({ slug: v.string() }))(),
        load: async () => ({}),
      });

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/templates/list",
      });

      const result = response.result as {
        resourceTemplates: Array<Record<string, unknown>>;
      };
      const tmpl = result.resourceTemplates.find((t) => t.name === "test:posts");
      assertExists(tmpl);
      assertEquals(tmpl.title, "Blog Post");
      assertEquals(tmpl.uriTemplate, "/posts/{slug}");
    });

    it("hides disabled resources from lists and direct reads", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      registerResource("test:private", {
        id: "test:private",
        pattern: "/private/:id",
        description: "Private resource",
        paramsSchema: defineSchema((v) => v.object({ id: v.string() }))(),
        load: async ({ id }) => ({ id }),
        mcp: { enabled: false },
      });
      registerResource("test:private-fixed", {
        id: "test:private-fixed",
        pattern: "private://config",
        description: "Private fixed resource",
        paramsSchema: defineSchema((v) => v.object({}))(),
        load: async () => ({}),
        mcp: { enabled: false },
      });

      const resourcesResponse = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/list",
      });
      const resources = (resourcesResponse.result as {
        resources: Array<Record<string, unknown>>;
      }).resources;
      assertEquals(
        resources.some((entry) => entry.name === "test:private-fixed"),
        false,
      );

      const templatesResponse = await server.handleRequest({
        jsonrpc: "2.0",
        id: 2,
        method: "resources/templates/list",
      });
      const templates = (templatesResponse.result as {
        resourceTemplates: Array<Record<string, unknown>>;
      }).resourceTemplates;
      assertEquals(templates.some((entry) => entry.name === "test:private"), false);

      const readResponse = await server.handleRequest({
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "/private/42" },
      });
      assertStringIncludes(readResponse.error?.message ?? "", "Resource not found");
    });

    it("reads parameterized resources with parsed schema values", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      registerResource(
        "test:articles",
        resource({
          pattern: "/articles/:tag",
          description: "Articles by tag",
          paramsSchema: defineSchema((v) =>
            v.object({
              limit: v.number().default(10),
              tag: v.string().transform((value) => `tag:${value}`),
            })
          )(),
          load: (params) => params,
        }),
      );

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "/articles/news" },
      });

      assertEquals(response.error, undefined);
      const result = response.result as { contents: Array<{ text: string }> };
      assertEquals(JSON.parse(result.contents[0].text), {
        limit: 10,
        tag: "tag:news",
      });
    });

    it("decodes encoded path and query parameters once before loading", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      registerResource(
        "test:encoded",
        resource({
          pattern: "/encoded/:path?filter=:filter",
          description: "Encoded resource",
          paramsSchema: defineSchema((v) => v.object({ path: v.string(), filter: v.string() }))(),
          load: (params) => params,
        }),
      );

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "/encoded/a%20b%2Fc+plus?filter=x+y%26z" },
      });

      assertEquals(response.error, undefined);
      const result = response.result as { contents: Array<{ text: string }> };
      assertEquals(JSON.parse(result.contents[0]!.text), {
        path: "a b/c+plus",
        filter: "x+y&z",
      });
    });

    it("treats malformed encoded parameters as not found without loading", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      let loadCalls = 0;
      registerResource(
        "test:malformed",
        resource({
          pattern: "/malformed/:value",
          description: "Malformed resource",
          paramsSchema: defineSchema((v) => v.object({ value: v.string() }))(),
          load: () => {
            loadCalls += 1;
            return {};
          },
        }),
      );

      const response = await server.handleRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "/malformed/%E0%A4%A" },
      });

      assertStringIncludes(response.error?.message ?? "", "Resource not found");
      assertEquals(loadCalls, 0);
    });

    it("rejects duplicate resource parameter names before MCP registration", () => {
      assertThrows(
        () =>
          registerResource(
            "test:duplicate",
            resource({
              pattern: "/duplicate/:id/:id",
              description: "Duplicate resource",
              paramsSchema: defineSchema((v) => v.object({ id: v.string() }))(),
              load: async () => ({}),
            }),
          ),
        TypeError,
        'Resource pattern contains duplicate parameter name "id"',
      );
    });
  });

  it("declares completions capability in initialize", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      },
    });
    const caps = (result.result as Record<string, unknown>)
      .capabilities as Record<string, unknown>;
    assertExists(caps.completions);
  });

  it("completion/complete returns empty values for unknown ref", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "completion/complete",
      params: {
        ref: { type: "ref/resource", uri: "unknown://template" },
        argument: { name: "param", value: "" },
      },
    });
    assertEquals(result.error, undefined);
    const data = result.result as {
      completion: { values: string[]; hasMore: boolean };
    };
    assertEquals(data.completion.values, []);
    assertEquals(data.completion.hasMore, false);
  });

  it("completion/complete returns empty values when argument is missing", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "completion/complete",
      params: {
        ref: { type: "ref/resource", uri: "test://x" },
      },
    });
    assertEquals(result.error, undefined);
    const data = result.result as {
      completion: { values: string[]; hasMore: boolean };
    };
    assertEquals(data.completion.values, []);
    assertEquals(data.completion.hasMore, false);
  });

  it("completion/complete returns empty values when ref is missing", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "completion/complete",
      params: {
        argument: { name: "param", value: "test" },
      },
    });
    assertEquals(result.error, undefined);
    const data = result.result as {
      completion: { values: string[]; hasMore: boolean };
    };
    assertEquals(data.completion.values, []);
    assertEquals(data.completion.hasMore, false);
  });

  it("stores client capabilities from initialize request", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { elicitation: { form: {}, url: {} } },
        clientInfo: { name: "test", version: "1.0" },
      },
    });
    assertEquals(server.clientSupportsElicitation("form"), true);
    assertEquals(server.clientSupportsElicitation("url"), true);
  });

  it("reports no elicitation support when client does not declare it", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      },
    });
    assertEquals(server.clientSupportsElicitation("form"), false);
    assertEquals(server.clientSupportsElicitation("url"), false);
  });

  it("treats empty elicitation capability as form-only support", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { elicitation: {} },
        clientInfo: { name: "test", version: "1.0" },
      },
    });
    assertEquals(server.clientSupportsElicitation("form"), true);
    assertEquals(server.clientSupportsElicitation("url"), false);
  });

  it("handles malformed elicitation capability without crashing", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { elicitation: true },
        clientInfo: { name: "test", version: "1.0" },
      },
    });
    assertEquals(server.clientSupportsElicitation("form"), false);
    assertEquals(server.clientSupportsElicitation("url"), false);
  });

  it("keeps elicitation capabilities isolated per HTTP session", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const handler = server.createHTTPHandler();

    const sessionA = await initSessionWithCapabilities(handler, { elicitation: { form: {} } });
    const sessionB = await initSessionWithCapabilities(handler, { elicitation: { url: {} } });

    assertEquals(server.clientSupportsElicitation("form", sessionA), true);
    assertEquals(server.clientSupportsElicitation("url", sessionA), false);
    assertEquals(server.clientSupportsElicitation("form", sessionB), false);
    assertEquals(server.clientSupportsElicitation("url", sessionB), true);
  });

  describe("Streamable HTTP session management", () => {
    it("returns MCP-Session-Id header on initialize response", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();
      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0" },
            },
          }),
        }),
      );
      assertEquals(response.status, 200);
      const sessionId = response.headers.get("MCP-Session-Id");
      assertExists(sessionId);
      assertEquals(sessionId.length > 0, true);

      const body = await response.json() as {
        result: {
          protocolVersion: string;
          serverInfo: { name: string };
        };
      };
      assertEquals(body.result.protocolVersion, "2025-11-25");
      assertEquals(body.result.serverInfo.name, "veryfront-mcp");
    });

    it("returns 400 when MCP-Session-Id is missing on post-init request", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      // First, initialize to create a session
      await initSession(handler);

      // Then make a request without session ID
      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }),
      );
      assertEquals(response.status, 400);
    });

    it("returns 404 for expired/unknown session ID", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      // Initialize to set the initialized flag
      await initSession(handler);

      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "MCP-Session-Id": "nonexistent-session",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      assertEquals(response.status, 404);
    });

    it("accepts DELETE to terminate session", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      // Initialize two sessions so one remains active after DELETE
      const sessionA = await initSession(handler);
      const sessionB = await initSession(handler);

      // DELETE session A
      const deleteResponse = await handler(
        deleteSessionRequest(sessionA),
      );
      assertEquals(deleteResponse.status, 200);

      // Terminated session returns 404 (session B still active, so check is enforced)
      const postResponse = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "MCP-Session-Id": sessionA,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }),
      );
      assertEquals(postResponse.status, 404);

      // Session B still works
      const okResponse = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "MCP-Session-Id": sessionB,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
        }),
      );
      assertEquals(okResponse.status, 200);
    });

    it("clears session-scoped elicitation capabilities after DELETE", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      const sessionId = await initSessionWithCapabilities(handler, { elicitation: { form: {} } });
      assertEquals(server.clientSupportsElicitation("form", sessionId), true);

      const deleteResponse = await handler(
        deleteSessionRequest(sessionId),
      );
      assertEquals(deleteResponse.status, 200);
      assertEquals(server.clientSupportsElicitation("form", sessionId), false);
    });

    it("returns 202 for JSON-RPC notifications", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      // Initialize
      const sessionId = await initSession(handler);

      // Send notification (no id field = notification)
      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "MCP-Session-Id": sessionId,
          },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        }),
      );
      assertEquals(response.status, 202);
    });

    it("returns 200 with JSON-RPC response for request with id: 0", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();
      const sessionId = await initSession(handler);

      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "MCP-Session-Id": sessionId,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list" }),
        }),
      );
      assertEquals(response.status, 200);
      const body = await response.json();
      assertEquals(body.id, 0);
      assertExists(body.result);
    });

    it("rejects unauthenticated DELETE when bearer auth is configured", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: {
          type: "bearer",
          validate: async (token: string) => token === "valid-token",
        },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "DELETE",
          headers: { "MCP-Session-Id": "some-session" },
        }),
      );
      assertEquals(response.status, 401);
    });

    it("returns 405 for unsupported HTTP methods", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();
      const response = await handler(
        new Request("http://localhost/mcp", { method: "PUT" }),
      );
      assertEquals(response.status, 405);
    });

    it("includes MCP-Session-Id in CORS allowed headers", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
        cors: { enabled: true, origins: ["https://example.com"] },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "OPTIONS",
          headers: { "Origin": "https://example.com" },
        }),
      );

      assertEquals(response.status, 204);
      const allowHeaders = response.headers.get("Access-Control-Allow-Headers");
      assertExists(allowHeaders);
      assertStringIncludes(allowHeaders, "MCP-Session-Id");
    });

    it("includes DELETE in CORS allowed methods", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
        cors: { enabled: true, origins: ["https://example.com"] },
      });

      const handler = server.createHTTPHandler();
      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "OPTIONS",
          headers: { "Origin": "https://example.com" },
        }),
      );

      const allowMethods = response.headers.get("Access-Control-Allow-Methods");
      assertExists(allowMethods);
      assertStringIncludes(allowMethods, "DELETE");
    });

    it("resets session requirement after all sessions are terminated", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      // Client initializes, creating a session
      const sessionId = await initSession(handler);

      // Terminate that session
      await handler(
        deleteSessionRequest(sessionId),
      );

      // After all sessions terminated, server should not require MCP-Session-Id
      // (no active sessions = pre-init state)
      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      assertEquals(response.status, 200);
    });

    it("isolates concurrent sessions independently", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      // Two clients initialize
      const sessionA = await initSession(handler);
      const sessionB = await initSession(handler);

      // Both sessions are distinct
      assertEquals(sessionA !== sessionB, true);

      // Both can make requests
      for (const sid of [sessionA, sessionB]) {
        const res = await handler(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "MCP-Session-Id": sid,
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          }),
        );
        assertEquals(res.status, 200);
      }

      // Terminate A — B still valid
      await handler(
        deleteSessionRequest(sessionA),
      );

      const resB = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "MCP-Session-Id": sessionB,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }),
      );
      assertEquals(resB.status, 200);

      // A is rejected
      const resA = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "MCP-Session-Id": sessionA,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
        }),
      );
      assertEquals(resA.status, 404);
    });

    it("accepts valid session ID on post-init requests", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();

      const sessionId = await initSession(handler);

      const response = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "MCP-Session-Id": sessionId,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        }),
      );
      assertEquals(response.status, 200);
    });
  });

  it("declares tasks capability in initialize", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0" },
      },
    });
    const caps = (result.result as Record<string, unknown>)
      .capabilities as Record<string, Record<string, unknown>>;
    assertExists(caps.tasks);
    assertExists(caps.logging);
  });

  it("logging/setLevel stores the level and returns empty result", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "logging/setLevel",
      params: { level: "warning" },
    });
    assertEquals(result.error, undefined);
    assertEquals(result.result, {});
  });

  it("extracts progressToken from _meta and passes to tool context", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    let capturedContext: Record<string, unknown> | undefined;

    registerTool(
      "test:progress",
      dynamicTool({
        id: "test:progress",
        description: "Captures context",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async (_input, context) => {
          capturedContext = context as Record<string, unknown>;
          return { ok: true };
        },
      }),
    );

    await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:progress", arguments: {}, _meta: { progressToken: "token-123" } },
    });

    assertExists(capturedContext);
    assertEquals(capturedContext?.progressToken, "token-123");
  });

  it("accepts notifications/cancelled without error", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1, reason: "User cancelled" },
    });
    assertEquals(result.error, undefined);
    assertEquals(result.result, {});
  });

  it("aborts an in-flight foreground tool when notifications/cancelled names its request", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    let resolveStarted!: () => void;
    let resolveAbort!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const abortObserved = new Promise<void>((resolve) => {
      resolveAbort = resolve;
    });

    registerTool(
      "test:foreground-abortable",
      dynamicTool({
        id: "test:foreground-abortable",
        description: "Foreground abortable tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: (_input, context) =>
          new Promise((resolve) => {
            resolveStarted();
            context?.signal?.addEventListener("abort", () => {
              resolveAbort();
              resolve({ aborted: true });
            });
            setTimeout(() => resolve({ aborted: false }), 200);
          }),
      }),
    );

    const call = server.handleRequest({
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: { name: "test:foreground-abortable", arguments: {} },
    });
    await started;

    await server.handleRequest({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 77, reason: "User cancelled" },
    });

    await Promise.race([
      abortObserved,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("cancel did not abort foreground tool execution")), 50)
      ),
    ]);

    const response = await call;
    const result = response.result as { content: Array<{ text: string }> };
    assertStringIncludes(result.content[0]!.text, '"aborted": true');
  });

  it("scopes foreground request cancellation to the HTTP session", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const handler = server.createHTTPHandler();
    const sessionA = await initSession(handler);
    const sessionB = await initSession(handler);

    let resolveStartedA!: () => void;
    let resolveStartedB!: () => void;
    let resolveCallB!: () => void;
    let resolveAbortB!: () => void;
    const startedA = new Promise<void>((resolve) => {
      resolveStartedA = resolve;
    });
    const startedB = new Promise<void>((resolve) => {
      resolveStartedB = resolve;
    });
    const abortB = new Promise<void>((resolve) => {
      resolveAbortB = resolve;
    });

    registerTool(
      "test:session-scoped-abort",
      dynamicTool({
        id: "test:session-scoped-abort",
        description: "Session-scoped abortable tool",
        inputSchema: defineSchema((v) => v.object({ label: v.string() }))(),
        execute: (input, context) =>
          new Promise((resolve) => {
            const { label } = input as { label: "a" | "b" };
            if (label === "a") {
              resolveStartedA();
            } else {
              resolveStartedB();
              resolveCallB = () => resolve({ label, aborted: false });
            }
            context?.signal?.addEventListener(
              "abort",
              () => {
                if (label === "b") resolveAbortB();
                resolve({ label, aborted: true });
              },
              { once: true },
            );
          }),
      }),
    );

    const headersA = { ...JSON_HEADERS, "MCP-Session-Id": sessionA };
    const headersB = { ...JSON_HEADERS, "MCP-Session-Id": sessionB };
    const callA = handler(jsonRpcRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:session-scoped-abort", arguments: { label: "a" } },
    }, headersA));
    const callB = handler(jsonRpcRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:session-scoped-abort", arguments: { label: "b" } },
    }, headersB));
    await Promise.all([startedA, startedB]);

    await handler(jsonRpcRequest({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1, reason: "User cancelled session A request" },
    }, headersA));

    const responseA = await callA;
    const bodyA = await responseA.json() as { result: { content: Array<{ text: string }> } };
    const resultA = JSON.parse(bodyA.result.content[0]!.text) as {
      label: string;
      aborted: boolean;
    };
    assertEquals(resultA, { label: "a", aborted: true });

    const sessionBAborted = await Promise.race([
      abortB.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 50)),
    ]);
    assertEquals(sessionBAborted, false);

    resolveCallB();
    const responseB = await callB;
    const bodyB = await responseB.json() as { result: { content: Array<{ text: string }> } };
    const resultB = JSON.parse(bodyB.result.content[0]!.text) as {
      label: string;
      aborted: boolean;
    };
    assertEquals(resultB, { label: "b", aborted: false });
  });

  it("logging/setLevel rejects invalid level", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "logging/setLevel",
      params: { level: "invalid_level" },
    });
    assertExists(result.error);
    assertEquals(result.error.code, -32602);
  });

  it("tools/call with task field returns CreateTaskResult immediately", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:slow",
      dynamicTool({
        id: "test:slow",
        description: "Slow tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => {
          await new Promise((r) => setTimeout(r, 50));
          return { done: true };
        },
      }),
    );
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:slow", arguments: {}, task: { ttl: 60000 } },
    });
    const res = result.result as { task: Record<string, unknown> };
    assertExists(res.task.taskId);
    assertEquals(res.task.status, "working");
    await server.waitForPendingTasks();
  });

  it("tasks/get returns task status", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:slow2",
      dynamicTool({
        id: "test:slow2",
        description: "Slow tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => {
          await new Promise((r) => setTimeout(r, 200));
          return { done: true };
        },
      }),
    );
    const createResult = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:slow2", arguments: {}, task: { ttl: 60000 } },
    });
    const taskId = (createResult.result as { task: { taskId: string } }).task.taskId;
    const getResult = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tasks/get",
      params: { taskId },
    });
    const task = getResult.result as Record<string, unknown>;
    assertExists(task.taskId);
    assertExists(task.status);
    await server.waitForPendingTasks();
  });

  it("tasks/cancel cancels a working task", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:slow3",
      dynamicTool({
        id: "test:slow3",
        description: "Slow tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => {
          await new Promise((r) => setTimeout(r, 100));
          return { done: true };
        },
      }),
    );
    const createResult = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:slow3", arguments: {}, task: { ttl: 60000 } },
    });
    const taskId = (createResult.result as { task: { taskId: string } }).task.taskId;
    const cancelResult = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tasks/cancel",
      params: { taskId },
    });
    assertEquals(
      (cancelResult.result as Record<string, unknown>).status,
      "cancelled",
    );
    await server.waitForPendingTasks();
  });

  it("tasks/cancel aborts the in-flight async tool", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    let resolveAbort!: () => void;
    const abortObserved = new Promise<void>((resolve) => {
      resolveAbort = resolve;
    });
    registerTool(
      "test:abortable",
      dynamicTool({
        id: "test:abortable",
        description: "Abortable tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: (_input, context) =>
          new Promise((resolve) => {
            context?.signal?.addEventListener("abort", () => {
              resolveAbort();
              resolve({ aborted: true });
            });
            setTimeout(() => resolve({ aborted: false }), 200);
          }),
      }),
    );
    const createResult = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:abortable", arguments: {}, task: { ttl: 60000 } },
    });
    const taskId = (createResult.result as { task: { taskId: string } }).task.taskId;

    await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tasks/cancel",
      params: { taskId },
    });

    await Promise.race([
      abortObserved,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("cancel did not abort tool execution")), 50)
      ),
    ]);
    await server.waitForPendingTasks();

    const getResult = await server.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tasks/get",
      params: { taskId },
    });
    assertEquals((getResult.result as Record<string, unknown>).status, "cancelled");
  });

  it("tasks/result returns completed task result", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:fast",
      dynamicTool({
        id: "test:fast",
        description: "Fast tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => ({ answer: 42 }),
      }),
    );
    const createResult = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:fast", arguments: {}, task: { ttl: 60000 } },
    });
    const taskId = (createResult.result as { task: { taskId: string } }).task.taskId;
    await server.waitForPendingTasks();
    const resultResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tasks/result",
      params: { taskId },
    });
    const payload = resultResp.result as { content: { text: string }[]; isError: boolean };
    assertEquals(payload.isError, false);
    assertExists(payload.content);
  });

  it("tasks/result returns error when task is still working", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:slow4",
      dynamicTool({
        id: "test:slow4",
        description: "Slow tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => {
          await new Promise((r) => setTimeout(r, 200));
          return { done: true };
        },
      }),
    );
    const createResult = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:slow4", arguments: {}, task: { ttl: 60000 } },
    });
    const taskId = (createResult.result as { task: { taskId: string } }).task.taskId;
    const resultResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tasks/result",
      params: { taskId },
    });
    assertExists(resultResp.error);
    assertEquals(resultResp.error!.code, -32002);
    await server.waitForPendingTasks();
  });

  it("async tool failure sets task status to failed", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    registerTool(
      "test:fail",
      dynamicTool({
        id: "test:fail",
        description: "Failing tool",
        inputSchema: defineSchema((v) => v.object({}))(),
        execute: async () => {
          throw new Error("tool broke");
        },
      }),
    );
    const createResult = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "test:fail", arguments: {}, task: { ttl: 60000 } },
    });
    const taskId = (createResult.result as { task: { taskId: string } }).task.taskId;
    await server.waitForPendingTasks();
    const getResult = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tasks/get",
      params: { taskId },
    });
    const task = getResult.result as Record<string, unknown>;
    assertEquals(task.status, "failed");
    assertEquals(task.statusMessage, "tool broke");
  });

  it("tasks/get returns error for unknown taskId", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tasks/get",
      params: { taskId: "nonexistent" },
    });
    assertExists(result.error);
    assertEquals(result.error!.code, -32602);
  });

  it("tasks/cancel returns error for unknown taskId", async () => {
    const server = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const result = await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tasks/cancel",
      params: { taskId: "nonexistent" },
    });
    assertExists(result.error);
  });

  describe("listChanged notifications", () => {
    it("calls onNotification when tools list changes", () => {
      const notifications: Array<{ method: string }> = [];
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      server.onNotification = (notification) => {
        notifications.push(notification as { method: string });
      };
      server.notifyToolsChanged();
      assertEquals(notifications.length, 1);
      assertEquals(notifications[0].method, "notifications/tools/list_changed");
    });

    it("calls onNotification for resources list changes", () => {
      const notifications: Array<{ method: string }> = [];
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      server.onNotification = (notification) => {
        notifications.push(notification as { method: string });
      };
      server.notifyResourcesChanged();
      assertEquals(notifications.length, 1);
      assertEquals(notifications[0].method, "notifications/resources/list_changed");
    });

    it("calls onNotification for prompts list changes", () => {
      const notifications: Array<{ method: string }> = [];
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      server.onNotification = (notification) => {
        notifications.push(notification as { method: string });
      };
      server.notifyPromptsChanged();
      assertEquals(notifications.length, 1);
      assertEquals(notifications[0].method, "notifications/prompts/list_changed");
    });

    it("does not throw when onNotification is not set", () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      server.notifyToolsChanged(); // should not throw
    });
  });

  describe("auth fail-closed (VULN-SRV-5)", () => {
    it("throws when no auth is configured (unset auth)", () => {
      assertThrows(
        () => {
          // deno-lint-ignore no-explicit-any -- testing runtime guard against missing auth
          createMCPServer({ enabled: true } as any);
        },
        Error,
        "MCP auth must be configured",
      );
    });

    it("error for unset auth mentions allowUnauthenticated for dev opt-in", () => {
      assertThrows(
        () => {
          // deno-lint-ignore no-explicit-any -- testing runtime guard against missing auth
          createMCPServer({ enabled: true } as any);
        },
        Error,
        "allowUnauthenticated: true",
      );
    });

    it("throws when auth.type is 'none' without allowUnauthenticated (undefined)", () => {
      assertThrows(
        () => {
          // deno-lint-ignore no-explicit-any -- testing runtime guard against {type:"none"} shorthand
          createMCPServer({ enabled: true, auth: { type: "none" } } as any);
        },
        Error,
        "allowUnauthenticated: true",
      );
    });

    it("throws when auth.type is 'none' with allowUnauthenticated: false", () => {
      assertThrows(
        () => {
          createMCPServer({
            enabled: true,
            // deno-lint-ignore no-explicit-any -- deliberately invalid: allow=false must reject
            auth: { type: "none", allowUnauthenticated: false } as any,
          });
        },
        Error,
        "allowUnauthenticated: true",
      );
    });

    it("throws when auth.type is 'none' with non-boolean allowUnauthenticated", () => {
      assertThrows(
        () => {
          createMCPServer({
            enabled: true,
            // deno-lint-ignore no-explicit-any -- deliberately invalid non-bool flag
            auth: { type: "none", allowUnauthenticated: "yes" } as any,
          });
        },
        Error,
        "allowUnauthenticated: true",
      );
    });

    it("throws when auth.type is unknown", () => {
      assertThrows(
        () => {
          createMCPServer({
            enabled: true,
            // deno-lint-ignore no-explicit-any -- deliberately invalid auth type
            auth: { type: "oauth" } as any,
          });
        },
        Error,
        "not supported",
      );
    });

    it("throws when auth.type is 'api-key' (no validator wiring yet)", () => {
      assertThrows(
        () => {
          createMCPServer({
            enabled: true,
            // deno-lint-ignore no-explicit-any -- api-key is not yet supported; must fail closed
            auth: { type: "api-key" } as any,
          });
        },
        Error,
        "not supported",
      );
    });

    it("succeeds with explicit allowUnauthenticated: true", () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      assertExists(server);
    });

    it("succeeds with bearer auth", () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "bearer", validate: async (t: string) => t === "ok" },
      });
      assertExists(server);
    });

    it("http-transport: bearer rejects missing token", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "bearer", validate: async (t: string) => t === "ok" },
      });
      const handler = server.createHTTPHandler();
      const res = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      assertEquals(res.status, 401);
    });

    it("http-transport: bearer rejects bad token", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "bearer", validate: async (t: string) => t === "ok" },
      });
      const handler = server.createHTTPHandler();
      const res = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer nope" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      assertEquals(res.status, 401);
    });

    it("http-transport: none + allowUnauthenticated accepts requests", async () => {
      const server = createMCPServer({
        enabled: true,
        auth: { type: "none", allowUnauthenticated: true },
      });
      const handler = server.createHTTPHandler();
      const res = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
      assertEquals(res.status, 200);
    });
  });
});
