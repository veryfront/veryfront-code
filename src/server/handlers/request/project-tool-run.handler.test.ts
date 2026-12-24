import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { role } from "#veryfront/tool/approval.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { createEmptyDiscoveryResult } from "#veryfront/discovery";
import { createControlPlaneSignature, createCtx } from "./internal-agent-run.test-helpers.ts";
import { ProjectToolRunHandler } from "./project-tool-run.handler.ts";

const path = "/api/control-plane/tools/run";
const inputSchema = defineSchema((v) => v.object({ value: v.string() }))();

describe("project tool single execution", () => {
  async function invoke(
    options: { throws?: boolean; approval?: boolean; denied?: boolean; unsigned?: boolean } = {},
  ) {
    let executions = 0;
    let discoveries = 0;
    const selected = tool({
      id: "echo",
      description: "Echo the fixture input",
      inputSchema,
      ...(options.approval ? { approval: { approvers: [role("admin")] } } : {}),
      ...(options.denied
        ? { approval: () => ({ denied: true as const, reason: "fixture refusal" }) }
        : {}),
      execute: (input, context) => {
        executions++;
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
        return createEmptyDiscoveryResult();
      },
      getTool: (id) => id === "echo" ? selected : undefined,
    });
    const body = JSON.stringify({
      requestId: "tool-1",
      projectId: "proj-1",
      surface: "studio",
      toolId: "echo",
      arguments: { value: "edited branch" },
      userId: "viewer-1",
      credentials: { authToken: "fixture-viewer-token" },
    });
    const { jws, publicKeyPem } = await createControlPlaneSignature(body, {
      requestId: "tool-1",
      requestMethod: "POST",
      requestPath: path,
    });
    const ctx = createCtx(publicKeyPem);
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
});
