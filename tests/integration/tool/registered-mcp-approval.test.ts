import "#veryfront/schemas/_test-setup.ts";
import { runRemoteIntegrationToolForAgent } from "#veryfront/integrations/remote-tools.ts";
import {
  bindToolCallStartOccurrence,
  runWithToolCallOccurrenceDispatch,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { observeFetchRequestInit, withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import {
  createPlatformRemoteMCPToolSource,
  createRemoteMCPToolSource,
} from "#veryfront/tool/remote-mcp.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

it("carries the approved occurrence only to the API, for the approved tool and the calls made inside it", async () => {
  const name = "tracker__close_issue";
  const call = { id: "call-1" };
  const occurrence = crypto.randomUUID();
  bindToolCallStartOccurrence(call, occurrence);
  const apiUrl = "https://api.test";
  const runId = crypto.randomUUID();
  const ctx = { runId, toolCallId: call.id, authToken: "test-token" };
  const input = { issue: 42 };
  const seen: unknown[] = [];
  const enclosing: unknown[] = [];
  const gate = createInputRequestApprovalGate({
    apiUrl,
    authToken: ctx.authToken,
    runId,
    fetch: (_url, init) => {
      const posted = JSON.parse(String(init?.body));
      assertEquals(posted.metadata.tool_call_occurrence, occurrence);
      return Promise.resolve(
        Response.json({
          input_request_id: crypto.randomUUID(),
          status: "submitted",
          response: { values: { decision: "approve" } },
        }),
      );
    },
  });
  await withEnv(
    { VERYFRONT_API_URL: apiUrl, VERYFRONT_API_BASE_URL: apiUrl },
    () =>
      withMockFetch((url, init) => {
        const req = observeFetchRequestInit(init);
        const body = JSON.parse(String(req.body));
        if (String(url).endsWith("/mcp")) {
          seen.push(body.params._meta?.registered_tool_call);
          enclosing.push(body.params._meta?.enclosing_tool_call);
          return Promise.resolve(
            Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [] } }),
          );
        }
        const identity = (header: string) => {
          const value = new Headers(req.headers).get(header);
          return value ? JSON.parse(decodeURIComponent(value)) : undefined;
        };
        seen.push(identity("x-veryfront-registered-tool-call"));
        enclosing.push(identity("x-veryfront-enclosing-tool-call"));
        assertEquals(body.arguments, input);
        return Promise.resolve(Response.json({ structuredContent: { ok: true } }));
      }, async () => {
        await runWithToolCallOccurrenceDispatch(call, async () => {
          await gate({
            toolName: name,
            input,
            toolCallId: call.id,
            policy: {},
            mcpServerId: crypto.randomUUID(),
          });
          await runRemoteIntegrationToolForAgent(name, input, ctx);
          await runRemoteIntegrationToolForAgent("tracker__list_issues", input, ctx);
          const config = { id: "veryfront-api", endpoint: apiUrl + "/mcp" };
          await createPlatformRemoteMCPToolSource(config).executeTool(name, input, ctx);
          await createRemoteMCPToolSource(config).executeTool(name, input, ctx);
          await createPlatformRemoteMCPToolSource(config).executeTool("create_file", input, ctx);
          await createRemoteMCPToolSource(config).executeTool("create_file", input, ctx);
        });
        await runRemoteIntegrationToolForAgent(name, input, ctx);
      }),
  );
  const binding = { tool_call_id: call.id, occurrence_id: occurrence };
  assertEquals(seen, [binding, undefined, binding, undefined, undefined, undefined, undefined]);
  // Another call made inside the approved one names that call and its tool, to the API alone.
  const inside = { tool_name: name, ...binding };
  assertEquals(enclosing, [
    undefined,
    inside,
    undefined,
    undefined,
    inside,
    undefined,
    undefined,
  ]);
});
