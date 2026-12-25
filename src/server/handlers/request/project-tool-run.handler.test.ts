import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { toolRegistry } from "#veryfront/tool/registry.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { role } from "#veryfront/tool/approval.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { createControlPlaneSignature, createCtx } from "./internal-agent-run.test-helpers.ts";
import { ProjectToolRunHandler } from "./project-tool-run.handler.ts";
import { deleteEnv, setEnv } from "#veryfront/platform/compat/process/env.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";

const path = "/api/control-plane/tools/run";
const inputSchema = defineSchema((v) => v.object({ value: v.string() }))();

describe("project tool single execution", () => {
  async function invoke(
    options: {
      requiresKey?: boolean;
      absent?: boolean;
      throws?: boolean;
      approval?: boolean;
      denied?: boolean;
      unsigned?: boolean;
      transform?: boolean;
      rawSchema?: boolean;
      validRawInput?: boolean;
      output?: unknown;
    } = {},
  ) {
    let executions = 0;
    let discoveries = 0;
    let parses = 0;
    const transformedSchema = defineSchema((v) =>
      v.object({
        value: v.string().transform((value) => {
          parses++;
          return `parsed:${value}`;
        }),
      })
    )();
    const contractSchema = options.transform ? transformedSchema : inputSchema;
    const selected = tool({
      id: "echo",
      ...(options.requiresKey
        ? {
          env: [
            { name: "WEATHER_API_KEY", required: true, secret: true },
            { name: "REGION", required: false, secret: false },
          ],
        }
        : {}),
      description: "Echo the fixture input",
      inputSchema: options.rawSchema
        ? {
          type: "object",
          properties: { value: { type: "number" } },
          required: ["value"],
        }
        : contractSchema,
      ...(options.approval ? { approval: { approvers: [role("admin")] } } : {}),
      ...(options.denied
        ? { approval: () => ({ denied: true as const, reason: "fixture refusal" }) }
        : {}),
      execute: (input, context) => {
        executions++;
        if ("output" in options) return Promise.resolve(options.output);
        if (options.throws) throw new Error("fixture failed");
        return Promise.resolve({
          credentialExposed: Object.hasOwn(context ?? {}, "authToken"),
          value: input.value,
          user: context?.userId,
          branch: context?.branch,
        });
      },
    });
    const handler = new ProjectToolRunHandler({
      ensureProjectDiscovery: async () => {
        discoveries++;
        const discovery = createEmptyDiscoveryResult();
        if (!options.absent) discovery.tools.set("echo", selected);
        return discovery;
      },
    });
    const body = JSON.stringify({
      requestId: "tool-1",
      projectId: "proj-1",
      surface: "studio",
      toolId: "echo",
      arguments: { value: options.validRawInput ? 42 : "edited branch" },
      userId: "viewer-1",
      credentials: { authToken: "fixture-viewer-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "tool-1",
      requestMethod: "POST",
      requestPath: path,
    });
    const ctx = createCtx(publicKeyPem);
    ctx.environmentName = "Development";
    ctx.requestContext = { branch: "feature/tool" } as typeof ctx.requestContext;
    const result = await handler.handle(
      new Request(`https://example.com${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(options.unsigned ? {} : { "x-veryfront-control-plane-jws": jws }),
        },
        body,
      }),
      ctx,
    );
    assertExists(result.response);
    return {
      status: result.response.status,
      body: await result.response.json(),
      executions,
      discoveries,
      parses,
    };
  }
  it("executes once with the signed viewer and selected branch", async () => {
    const result = await invoke();
    assertEquals(result.status, 200);
    assertEquals(result.executions, 1);
    assertEquals(result.discoveries, 1);
    assertEquals(result.body.structuredContent, {
      credentialExposed: false,
      value: "edited branch",
      user: "viewer-1",
      branch: "feature/tool",
    });
    assertEquals(result.body.isError, false);
  });
  it("names the missing variable before calling the tool and uses only the selected environment", async () => {
    const missing = await runWithProjectEnv({}, () => invoke({ requiresKey: true }));
    assertEquals(missing.executions, 0);
    assertEquals(missing.body, {
      isError: true,
      content: [{ type: "text", text: "WEATHER_API_KEY isn't set in Development" }],
    });
    const ready = await runWithProjectEnv(
      { WEATHER_API_KEY: "fixture" },
      () => invoke({ requiresKey: true }),
    );
    assertEquals(ready.executions, 1);
    assertEquals(ready.body.isError, false);
  });
  it("refuses an empty required value before execution", async () => {
    const result = await runWithProjectEnv(
      { WEATHER_API_KEY: "" },
      () => invoke({ requiresKey: true }),
    );
    assertEquals(result.executions, 0);
    assertEquals(result.body.content[0].text, "WEATHER_API_KEY isn't set in Development");
  });
  it("checks the same scoped writes and deletions as getEnv", async () => {
    await runWithProjectEnv({}, async () => {
      setEnv("WEATHER_API_KEY", "fixture");
      assertEquals((await invoke({ requiresKey: true })).executions, 1);
    });
    await runWithProjectEnv({ WEATHER_API_KEY: "fixture" }, async () => {
      deleteEnv("WEATHER_API_KEY");
      assertEquals((await invoke({ requiresKey: true })).executions, 0);
    });
  });
  it("requires a project environment for hosted declarations", async () => {
    const result = await invoke({ requiresKey: true });
    assertEquals(result.executions, 0);
    assertEquals(result.body.isError, true);
  });
  it("does not execute a registry tool absent from this discovery result", async () => {
    const stale = tool({
      id: "echo",
      description: "Old revision",
      inputSchema,
      execute: () => "stale",
    });
    toolRegistry.register("echo", stale);
    try {
      const result = await invoke({ absent: true });
      assertEquals(result.status, 404);
      assertEquals(result.executions, 0);
    } finally {
      toolRegistry.delete("echo");
    }
  });
  it("refuses unsigned calls before discovery or execution", async () => {
    const result = await invoke({ unsigned: true });
    assertEquals(result.status, 401);
    assertEquals(result.discoveries, 0);
    assertEquals(result.executions, 0);
  });
  it("keeps approval enforcement and returns the refusal as a tool error", async () => {
    const result = await invoke({ approval: true });
    assertEquals(result.status, 200);
    assertEquals(result.body.isError, true);
    assertEquals(result.executions, 0);
  });
  it("marks a per-call approval denial as an error", async () => {
    const result = await invoke({ denied: true });
    assertEquals(result.body.isError, true);
    assertEquals(result.executions, 0);
  });
  it("returns a thrown tool error without a transport 500", async () => {
    const result = await invoke({ throws: true });
    assertEquals(result.status, 200);
    assertEquals(result.body.isError, true);
    assertEquals(result.executions, 1);
  });
  it("rejects invalid raw JSON Schema input before execution", async () => {
    const result = await invoke({ rawSchema: true });
    assertEquals(result.status, 200);
    assertEquals(result.body.isError, true);
    assertEquals(result.executions, 0);
  });
  it("executes valid raw JSON Schema input", async () => {
    const result = await invoke({ rawSchema: true, validRawInput: true });
    assertEquals(result.body.isError, false);
    assertEquals(result.executions, 1);
    assertEquals(result.body.structuredContent.value, 42);
  });
  for (
    const output of [
      '{"error":"tool_error","message":"not found"}',
      { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
    ]
  ) {
    it(`classifies native error output ${JSON.stringify(output)}`, async () => {
      const result = await invoke({ output });
      assertEquals(result.body.isError, true);
    });
  }
  it("preserves deferred integration authentication actions as successful results", async () => {
    const result = await invoke({
      output: {
        error: "authentication_required",
        integration: "gmail",
        connectUrl: "https://example.com/connect",
      },
    });
    assertEquals(result.body.isError, false);
  });
  it("parses contract transforms exactly once", async () => {
    const result = await invoke({ transform: true });
    assertEquals(result.body.isError, false);
    assertEquals(result.parses, 1);
    assertEquals(result.body.structuredContent.value, "parsed:edited branch");
  });
});
