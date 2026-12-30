import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Synthetic fixture following https://docs.klarna.com/api/ordermanagement/.
describe("Klarna refund detail read", () => {
  it("reads a refund with encoded order and refund IDs", async () => {
    const toolId = "klarna__get_refund";
    const connector = connectors.find((candidate) => candidate.name === "klarna");
    const tool = connector?.tools.find((candidate) => candidate.id === toolId);
    assert(tool?.endpoint, "Missing Klarna refund detail endpoint");
    const endpoint = tool.endpoint;
    assertEquals(tool.kind, "read");
    assertEquals(tool.requiresWrite, false);
    assertEquals(toolDefinition({ ...tool, id: toolId }, endpoint, []).annotations, {
      readOnlyHint: true,
      destructiveHint: false,
    });
    const data = { refund_id: "refund/id", refunded_amount: 1200 };
    let calls = 0;
    const invoke = (args: Record<string, unknown>, host = "api.klarna.com") =>
      executeLocalIntegrationEndpoint({
        connectorName: "klarna",
        toolId,
        endpoint: { ...endpoint, url: endpoint.url.replace("{{env.KLARNA_API_HOST}}", host) },
        args,
        authHeaders: {},
        allowedOrigin: `https://${host}`,
        transport: ({ url, init }) => {
          calls++;
          assertEquals(
            url.href,
            `https://${host}/ordermanagement/v1/orders/order%2Fid/refunds/refund%2Fid`,
          );
          assertEquals(init.method, "GET");
          assertEquals(init.body, undefined);
          return Promise.resolve(Response.json(data));
        },
      });
    const args = { orderId: "order/id", refundId: "refund/id" };
    assertEquals(await invoke(args), data);
    assertEquals(await invoke(args, "api-na.playground.klarna.com"), data);
    const validCalls = calls;
    for (const key of ["orderId", "refundId"]) {
      const missing: Record<string, unknown> = { ...args };
      delete missing[key];
      await assertRejects(() => invoke(missing), Error, `"${key}" is required`);
      await assertRejects(
        () => invoke({ ...args, [key]: 123 }),
        Error,
        `"${key}" must have type "string"`,
      );
    }
    assertEquals(calls, validCalls);
  });
});
