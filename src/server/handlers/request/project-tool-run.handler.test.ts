import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import type { Logger } from "#veryfront/utils/logger/logger.ts";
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
import { RUN_OUTPUT_LIMIT_BYTES } from "#veryfront/task/run-output-limit.ts";
import { withRequestTimeout } from "#veryfront/server/runtime-handler/timeout-manager.ts";

const path = "/api/control-plane/tools/run";
const inputSchema = defineSchema((v) => v.object({ value: v.string() }))();

describe("project tool single execution", () => {
  async function invoke(
    options: {
      signal?: AbortSignal;
      onDiscovery?: () => void;
      onExecute?: () => void;
      declared?: string[];
      admitted?: unknown;
      requiresKey?: boolean;
      keyName?: string;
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
      delegatedIntegrationTools: options.declared,
      ...(options.requiresKey
        ? {
          env: [
            { name: options.keyName ?? "WEATHER_API_KEY", required: true, secret: true },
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
        options.onExecute?.();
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
        options.onDiscovery?.();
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
      delegatedIntegrationTools: options.admitted,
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
        signal: options.signal,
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
  it("refuses integration operations without an isolated binding before checking input", async () => {
    const read = ["github__list_issues"];
    for (
      const [admitted, declared] of [[undefined, read], [read, undefined], [read, read], [read, [
        "github__create_issue",
      ]]]
    ) {
      const result = await invoke({ admitted, declared, transform: true });
      assertEquals(result.executions, 0);
      assertEquals(result.parses, 0);
      assertEquals(result.body.isError, true);
      if (admitted) assertEquals(result.discoveries, 0);
    }
  });

  it("rejects malformed signed integration operations before loading project code", async () => {
    for (const admitted of ["github__list_issues", ["*"], [42], null]) {
      const result = await invoke({ admitted });
      assertEquals(result.status, 400);
      assertEquals(result.discoveries, 0);
    }
  });

  it("captures what a directly run tool prints", async () => {
    const lines: { message: string; fields: Record<string, unknown> }[] = [];
    function recording(fields: Record<string, unknown>): Logger {
      const write = (message: string) => {
        if (fields.event_kind === "route_console") lines.push({ message, fields });
      };
      return {
        debug: write,
        info: write,
        warn: write,
        error: write,
        child: (extra) => recording({ ...fields, ...extra }),
        component: () => recording(fields),
        time: (_label, fn) => fn(),
      };
    }
    const result = await runWithRequestContext({
      requestId: "direct-console",
      projectId: "proj-1",
      logger: recording({ project_id: "proj-1" }),
    }, () =>
      invoke({
        onExecute: () => console.error("direct tool marker"),
      }));
    assertEquals(result.body.isError, false);
    assertEquals(
      lines.map(({ message, fields }) => [message, fields.project_id, fields.tool_name]),
      [["direct tool marker", "proj-1", "echo"]],
    );
  });
  it("never invokes a tool after the caller cancelled during discovery", async () => {
    const caller = new AbortController();
    const result = await invoke({
      signal: caller.signal,
      onDiscovery: () => caller.abort(),
    });
    assertEquals(result.discoveries, 1);
    assertEquals(result.executions, 0);
    assertEquals(result.body.isError, true);
  });
  it("discards a tool result after cancellation", async () => {
    const caller = new AbortController();
    const result = await invoke({
      signal: caller.signal,
      onExecute: () => caller.abort(),
    });
    assertEquals(result.executions, 1);
    assertEquals(result.body.isError, true);
    assertEquals(result.body.structuredContent, undefined);
  });
  it("does not start execution when discovery consumes the deadline before the timer runs", async () => {
    let now = 100;
    let executions: number | undefined;
    const { response, settled } = await withRequestTimeout(
      async (signal) => {
        const result = await invoke({
          signal,
          onDiscovery: () => {
            now += 25_000;
          },
        });
        executions = result.executions;
        return Response.json(result.body);
      },
      path,
      "POST",
      { now: () => now, timeoutMs: 900_000 },
    );
    await settled;
    assertEquals(executions, 0);
    assertEquals(response.status, 504);
  });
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
  it("allows exactly the run output limit and fails one UTF-8 byte over it", async () => {
    const native = (text: string) => ({ content: [{ type: "text", text }], isError: false });
    const overhead = JSON.stringify(native("")).length;
    const text = "é" + "x".repeat(RUN_OUTPUT_LIMIT_BYTES - overhead - 2);
    const allowed = await invoke({ output: native(text) });
    assertEquals(allowed.body, native(text));

    const over = await invoke({ output: native(text + "x") });
    assertEquals(over.executions, 1);
    assertEquals(over.status, 200);
    assertEquals(over.body.isError, true);
    assertEquals(over.body, {
      content: [{
        type: "text",
        text: "Run output is 1048577 bytes, over the limit of 1048576 bytes",
      }],
      isError: true,
    });
  });
  it("counts both the text and structured representations of an object", async () => {
    const result = await invoke({ output: { value: "x".repeat(RUN_OUTPUT_LIMIT_BYTES / 2) } });
    assertEquals(result.body.isError, true);
    assertEquals(result.body.structuredContent, undefined);
  });
  it("bounds diagnostics derived from project declarations before execution", async () => {
    const result = await invoke({ requiresKey: true, keyName: "X".repeat(RUN_OUTPUT_LIMIT_BYTES) });
    assertEquals(result.executions, 0);
    assertEquals(result.body.isError, true);
    assertEquals(result.body.content[0].text.includes("over the limit"), true);
  });
  it("sends the measured JSON without serializing native content again", async () => {
    let reads = 0;
    const part = {
      toJSON() {
        return { type: "text", text: ++reads === 1 ? "once" : "twice" };
      },
    };
    const result = await invoke({ output: { content: [part] } });
    assertEquals(reads, 1);
    assertEquals(result.body.content, [{ type: "text", text: "once" }]);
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
