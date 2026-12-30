import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { dynamicTool } from "#veryfront/tool";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { clearMCPRegistry, registerTool } from "./registry.ts";
import { createMCPServer } from "./server.ts";

const MCP_URL = "http://localhost/mcp";
const TOKENS = new Set(["token-a", "token-b"]);

type Handler = (request: Request) => Promise<Response>;
type RpcBody = { result?: Record<string, unknown>; error?: { code: number; message: string } };

function bearerServer() {
  return createMCPServer({
    enabled: true,
    auth: { type: "bearer", validate: async (token: unknown) => TOKENS.has(String(token)) },
  });
}

function headers(token: string, sessionId?: string): Record<string, string> {
  const result: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };
  if (sessionId) result["MCP-Session-Id"] = sessionId;
  return result;
}

function rpc(
  handler: Handler,
  token: string,
  sessionId: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Response> {
  return handler(
    new Request(MCP_URL, {
      method: "POST",
      headers: headers(token, sessionId),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
}

async function rpcBody(
  handler: Handler,
  token: string,
  sessionId: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
): Promise<RpcBody> {
  return await (await rpc(handler, token, sessionId, method, params)).json();
}

function resultOf(body: RpcBody): Record<string, unknown> {
  if (body.result === undefined) throw new Error(`expected a result, got ${JSON.stringify(body)}`);
  return body.result;
}

function taskIdOf(body: RpcBody): string {
  return (resultOf(body).task as { taskId: string }).taskId;
}

async function initialize(handler: Handler, token: string): Promise<string> {
  const response = await rpc(handler, token, undefined, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0" },
  });
  await response.body?.cancel();
  const sessionId = response.headers.get("MCP-Session-Id");
  if (!sessionId) throw new Error("no MCP-Session-Id");
  return sessionId;
}

function registerEcho(id: string, mcp: Record<string, unknown> = { enabled: true }) {
  registerTool(
    id,
    dynamicTool({
      id,
      description: "echo",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: async () => ({ ok: true }),
      mcp,
    }),
  );
}

function registerBlocking(id: string): () => void {
  let release = () => {};
  const gate = new Promise<void>((resolve) => release = resolve);
  registerTool(
    id,
    dynamicTool({
      id,
      description: "waits",
      inputSchema: defineSchema((v) => v.object({}))(),
      execute: async () => {
        await gate;
        return { ok: true };
      },
      mcp: { enabled: true },
    }),
  );
  return release;
}

describe("mcp/server callers", () => {
  beforeEach(() => clearMCPRegistry());
  afterEach(() => clearMCPRegistry());

  it("returns task metadata and results through HTTP", async () => {
    registerEcho("test:echo");
    const server = bearerServer();
    const handler = server.createHTTPHandler();
    const sessionA = await initialize(handler, "token-a");
    const sessionB = await initialize(handler, "token-b");

    const started = await rpcBody(handler, "token-a", sessionA, "tools/call", {
      name: "test:echo",
      arguments: {},
      task: {},
    });
    const taskId = taskIdOf(started);
    await server.waitForPendingTasks();

    const listA = await rpcBody(handler, "token-a", sessionA, "tasks/list");
    assertEquals((resultOf(listA).tasks as Array<{ taskId: string }>).map((t) => t.taskId), [
      taskId,
    ]);
    const resultA = await rpcBody(handler, "token-a", sessionA, "tasks/result", { taskId });
    assertEquals(resultA.result?.isError, false);

    const listB = await rpcBody(handler, "token-b", sessionB, "tasks/list");
    assertEquals(listB.result?.tasks, []);
    for (const method of ["tasks/get", "tasks/result"]) {
      const response = await rpcBody(handler, "token-b", sessionB, method, { taskId });
      assertEquals(response.error?.code, -32602, method);
      assertEquals(response.error?.message, `Task not found: ${taskId}`, method);
    }
  });

  it("handles task cancellation through HTTP", async () => {
    const release = registerBlocking("test:wait");
    const server = bearerServer();
    const handler = server.createHTTPHandler();
    const sessionA = await initialize(handler, "token-a");
    const sessionB = await initialize(handler, "token-b");

    const started = await rpcBody(handler, "token-a", sessionA, "tools/call", {
      name: "test:wait",
      arguments: {},
      task: {},
    });
    const taskId = taskIdOf(started);

    const cancelB = await rpcBody(handler, "token-b", sessionB, "tasks/cancel", { taskId });
    assertEquals(cancelB.error?.message, `Task not found: ${taskId}`);
    const stillA = await rpcBody(handler, "token-a", sessionA, "tasks/get", { taskId });
    assertEquals(stillA.result?.status, "working");

    const cancelA = await rpcBody(handler, "token-a", sessionA, "tasks/cancel", { taskId });
    assertEquals(cancelA.result?.status, "cancelled");
    release();
    await server.waitForPendingTasks();
  });

  it("handles HTTP session reuse and cleanup", async () => {
    registerEcho("test:echo");
    const handler = bearerServer().createHTTPHandler();
    const sessionA = await initialize(handler, "token-a");

    const ownResponse = await rpc(handler, "token-a", sessionA, "tools/list");
    assertEquals(ownResponse.status, 200);
    await ownResponse.body?.cancel();

    const otherResponse = await rpc(handler, "token-b", sessionA, "tools/list");
    assertEquals(otherResponse.status, 404);
    await otherResponse.body?.cancel();

    const otherDelete = await handler(
      new Request(MCP_URL, { method: "DELETE", headers: headers("token-b", sessionA) }),
    );
    assertEquals(otherDelete.status, 200);
    const afterDelete = await rpc(handler, "token-a", sessionA, "tools/list");
    assertEquals(afterDelete.status, 200);
    await afterDelete.body?.cancel();
  });

  it("applies tool configuration to direct and HTTP requests", async () => {
    registerEcho("test:private", { enabled: true, requiresAuth: true });
    registerEcho("test:public", { enabled: true });

    const open = createMCPServer({
      enabled: true,
      auth: { type: "none", allowUnauthenticated: true },
    });
    const listed = await open.handleRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assertEquals(
      (listed.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
      ["test:public"],
    );
    const refused = await open.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "test:private", arguments: {} },
    });
    assertEquals(refused.error?.code, -32601);

    const server = bearerServer();
    const handler = server.createHTTPHandler();
    const sessionA = await initialize(handler, "token-a");
    const direct = await server.handleRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      undefined,
      sessionA,
    );
    assertEquals(direct.result, listed.result);
    const authed = await rpcBody(handler, "token-a", sessionA, "tools/list");
    assertEquals(
      (resultOf(authed).tools as Array<{ name: string }>).map((t) => t.name).sort(),
      ["test:private", "test:public"],
    );
    const called = await rpcBody(handler, "token-a", sessionA, "tools/call", {
      name: "test:private",
      arguments: {},
    });
    assertEquals(called.result?.isError, false);
  });
});
