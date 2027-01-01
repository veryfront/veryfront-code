import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import {
  executeLocalIntegrationEndpoint,
  type LocalIntegrationEndpointTransport,
} from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const connector = connectors.find((candidate) => candidate.name === "help-scout")!;
const origin = "https://api.helpscout.net";

function execute(
  id: string,
  args: Record<string, unknown>,
  transport: LocalIntegrationEndpointTransport,
) {
  const tool = connector.tools.find((candidate) => candidate.id === "help-scout__" + id);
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

const threads = {
  _embedded: { threads: [{ id: 8, body: "Question" }] },
  page: { number: 2, totalPages: 3 },
};
const customer = { firstName: "Ada", emails: [{ type: "work", value: "ada@example.com" }] };
const changes = [{ op: "replace", path: "/jobTitle", value: "Analyst" }];
const reads: [string, Record<string, unknown>, string, unknown][] = [
  ["list_threads", { conversationId: "45", page: 2 }, "/conversations/45/threads?page=2", threads],
  ["get_customer", { customerId: "12" }, "/customers/12", { id: 12, firstName: "Ada" }],
  [
    "list_saved_replies",
    { mailboxId: "9", includeChatReplies: true },
    "/mailboxes/9/saved-replies?includeChatReplies=true",
    [{ id: 10, preview: "Thanks" }],
  ],
  ["get_saved_reply", { mailboxId: "9", savedReplyId: "10" }, "/mailboxes/9/saved-replies/10", {
    id: 10,
    text: "Thanks for asking.",
  }],
];

const updates: [string, Record<string, unknown>, string, unknown][] = [
  ["update_conversation_status", { conversationId: "45", value: "pending" }, "/conversations/45", {
    op: "replace",
    path: "/status",
    value: "pending",
  }],
  [
    "update_conversation_subject",
    { conversationId: "45", value: "Shipping" },
    "/conversations/45",
    { op: "replace", path: "/subject", value: "Shipping" },
  ],
  ["assign_conversation", { conversationId: "45", value: 17 }, "/conversations/45", {
    op: "replace",
    path: "/assignTo",
    value: 17,
  }],
  ["unassign_conversation", { conversationId: "45" }, "/conversations/45", {
    op: "remove",
    path: "/assignTo",
  }],
  ["update_customer", { customerId: "12", changes }, "/customers/12", changes],
];

describe("Help Scout Inbox API", () => {
  for (const [id, args, path, response] of reads) {
    it("preserves the provider response for " + id, async () => {
      const result = await execute(id, args, ({ url, init }) => {
        assertEquals(String(url), origin + "/v2" + path);
        assertEquals(init.method, "GET");
        assertEquals(init.body, undefined);
        return Promise.resolve(Response.json(response));
      });
      assertEquals(result, response);
    });
  }

  for (const [id, args, path, body] of updates) {
    it("sends the documented patch for " + id, async () => {
      const result = await execute(id, args, ({ url, init }) => {
        assertEquals(String(url), origin + "/v2" + path);
        assertEquals(init.method, "PATCH");
        assertEquals(JSON.parse(String(init.body)), body);
        return Promise.resolve(new Response(null, { status: 204 }));
      });
      assertEquals(result, null);
    });
  }

  it("creates a customer with email entries and accepts an empty 201", async () => {
    const result = await execute("create_customer", customer, ({ url, init }) => {
      assertEquals(String(url), origin + "/v2/customers");
      assertEquals(init.method, "POST");
      assertEquals(JSON.parse(String(init.body)), customer);
      return Promise.resolve(
        new Response(null, { status: 201, headers: { Location: origin + "/v2/customers/12" } }),
      );
    });
    assertEquals(result, { success: true, status: 201, response_omitted: "unreadable" });
  });

  it("marks the sends and tag replacement as destructive and scopes triage to writes", () => {
    for (const tool of connector.tools) {
      const id = tool.id!.slice("help-scout__".length);
      const destructive = ["create_reply", "create_conversation", "update_tags"].includes(id);
      const write = destructive || ["create_customer", "add_note"].includes(id) ||
        updates.some(([name]) => name === id);
      const ordinaryKind = write ? "write" : "read";
      assertEquals(tool.kind, destructive ? "destructive" : ordinaryKind, id);
      assertEquals(tool.requiresWrite, write, id);
      const definition = toolDefinition({ ...tool, id: tool.id! }, tool.endpoint!, []);
      assertEquals(definition.annotations?.readOnlyHint, !write, id);
      if (id === "update_conversation_subject") {
        assertEquals(Object.keys(definition.parameters.properties ?? {}), [
          "conversationId",
          "value",
        ]);
      }
    }
  });

  it("prevents a subject edit from being redirected to draft publication", async () => {
    await execute("update_conversation_subject", {
      conversationId: "45",
      path: "/draft",
      op: "move",
      value: "Billing",
    }, ({ init }) => {
      assertEquals(JSON.parse(String(init.body)), {
        op: "replace",
        path: "/subject",
        value: "Billing",
      });
      return Promise.resolve(new Response(null, { status: 204 }));
    });
  });

  it("rejects malformed or destructive updates before transport", async () => {
    const invalid: [string, Record<string, unknown>, string][] = [
      ["update_conversation_status", { conversationId: "1", value: "deleted" }, "value"],
      ["assign_conversation", { conversationId: "1", value: 0 }, "value"],
      ["update_customer", { customerId: "2", changes: [] }, "changes"],
      ["update_customer", {
        customerId: "2",
        changes: [{ op: "replace", path: "/firstName", value: "A".repeat(41) }],
      }, "changes"],
      [
        "update_customer",
        { customerId: "2", changes: [{ op: "remove", path: "/emails/1" }] },
        "changes",
      ],
      ["create_customer", { emails: [{ value: "a@example.com", type: "bad" }] }, "emails"],
    ];
    for (const [id, args, field] of invalid) {
      await assertRejects(
        () =>
          execute(id, args, () => {
            throw new Error("Unexpected request");
          }),
        Error,
        '"' + field + '"',
      );
    }
  });
});
