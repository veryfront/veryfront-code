import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { maskOldToolOutputs } from "#veryfront/chat/message-prep.ts";
import { connectors } from "./_data.ts";
import {
  executeLocalIntegrationEndpoint,
  type LocalIntegrationEndpointTransport,
} from "./local-endpoint-executor.ts";

const connector = connectors.find((entry) => entry.name === "customer-io")!;
const origin = "https://api.customer.io";

function run(
  id: string,
  args: Record<string, unknown>,
  transport: LocalIntegrationEndpointTransport,
) {
  const tool = connector.tools.find((entry) => entry.id === "customer-io__" + id);
  assertExists(tool?.endpoint, id);
  return executeLocalIntegrationEndpoint({
    connectorName: connector.name,
    toolId: tool.id!,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: origin,
    transport,
  });
}

const page = { start: "n+/=", limit: 5 };
const range = { start_ts: 1767225600, end_ts: 1767312000 };
const customer = { customerId: "user+1@example.org", id_type: "email" };
const reads = [
  ["list_customer_messages", "customers/user%2B1%40example.org/messages", customer, {
    id_type: "email",
    ...page,
    ...range,
  }, { messages: [{ id: "m1" }], next: "cursor" }],
  ["list_customer_activities", "customers/user%2B1%40example.org/activities", customer, {
    id_type: "email",
    ...page,
    type: "event",
    name: "order placed",
  }, { activities: [{ id: "a1" }], next: "cursor" }],
  ["list_messages", "messages", {}, {
    ...page,
    ...range,
    type: "email",
    metric: "delivered",
    drafts: false,
    campaign_id: 7,
    newsletter_id: 4,
    action_id: 2,
    get_tracked_responses: true,
  }, { messages: [{ id: "m2" }], next: "cursor" }],
  ["get_message", "messages/m%2B1", { messageId: "m+1" }, { get_tracked_responses: true }, {
    message: { id: "m+1" },
  }],
  ["list_broadcasts", "broadcasts", {}, {}, { broadcasts: [{ id: 8 }] }],
  ["get_broadcast", "broadcasts/8", { broadcastId: 8 }, {}, { broadcast: { id: 8 } }],
  ["get_broadcast_metrics", "broadcasts/8/metrics", { broadcastId: 8 }, {
    period: "weeks",
    steps: 2,
    type: "push",
  }, { metric: { series: [] } }],
  ["get_broadcast_trigger", "campaigns/8/triggers/3", { broadcastId: 8, triggerId: 3 }, {}, {
    trigger: { id: 3 },
  }],
] as const;

describe("Customer.io App API", () => {
  it("classifies both outbound sends as destructive and discovery as read-only", () => {
    const sends = ["customer-io__send_transactional_email", "customer-io__trigger_broadcast"];
    for (const tool of connector.tools) {
      const send = sends.includes(tool.id!);
      assertEquals(tool.kind, send ? "destructive" : "read", tool.id);
      assertEquals(tool.requiresWrite, send, tool.id);
    }
  });

  for (const [id, path, args, query, response] of reads) {
    it(`requests ${id} and retains the response envelope`, async () => {
      const result = await run(id, { ...args, ...query }, ({ url, init }) => {
        assertEquals(init.method, "GET");
        assertEquals(url.origin + url.pathname, origin + "/v1/" + path);
        assertEquals(
          Object.fromEntries(url.searchParams),
          Object.fromEntries(Object.entries(query).map(([key, value]) => [key, String(value)])),
        );
        return Promise.resolve(Response.json(response));
      });
      assertEquals(result, response);
    });
  }

  it("keeps delivery IDs and the next cursor without retaining recipients in history", () => {
    const toolName = "customer-io__list_messages";
    const masked = maskOldToolOutputs([
      { role: "user", content: "Check deliveries" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "check", toolName, input: {} }],
      },
      {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: "check",
          toolName,
          output: {
            type: "json",
            value: {
              messages: [{
                id: "m1",
                recipient: "person@example.org",
                subject: "text".repeat(900),
              }],
              next: "n+/=",
            },
          },
        }],
      },
      { role: "user", content: "Next page" },
    ])[2];
    if (masked?.role !== "tool" || masked.content[0]?.output.type !== "text") {
      throw new Error("Missing historical result");
    }
    const summary = JSON.parse(masked.content[0].output.value);
    assertEquals(summary.messages, [{ id: "m1" }]);
    assertEquals(summary.next, "n+/=");
  });

  it("rejects invalid filters and missing identifiers before requesting data", async () => {
    const unexpected = () => {
      throw new Error("Unexpected request");
    };
    await assertRejects(
      () => run("list_messages", { metric: "unknown" }, unexpected),
      Error,
      "metric",
    );
    await assertRejects(
      () => run("get_broadcast_trigger", { broadcastId: 8 }, unexpected),
      Error,
      "triggerId",
    );
    await assertRejects(
      () => run("list_customer_activities", { ...customer, id_type: "other" }, unexpected),
      Error,
      "id_type",
    );
  });
});
