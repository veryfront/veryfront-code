import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { maskOldToolOutputs } from "#veryfront/chat/message-prep.ts";
import type { ProviderModelMessage } from "#veryfront/chat/types.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://raw.githubusercontent.com/frontapp/front-api-specs/main/core-api/core-api.json
const ORIGIN = "https://api2.frontapp.com";
const connector = connectors.find((candidate) => candidate.name === "front")!;
const spec = (id: string) => connector.tools.find((tool) => tool.id === `front__${id}`)!;

type Case = readonly [
  id: string,
  method: string,
  path: string,
  args: Record<string, unknown>,
  query: Record<string, string>,
  body: unknown,
];

const cases: Case[] = [
  [
    "create_draft",
    "POST",
    "/conversations/cnv_1/drafts",
    {
      conversationId: "cnv_1",
      body: "Thanks!",
      channel_id: "cha_1",
      to: ["ada@example.com"],
      author_id: "tea_1",
      mode: "private",
    },
    {},
    {
      body: "Thanks!",
      channel_id: "cha_1",
      to: ["ada@example.com"],
      author_id: "tea_1",
      mode: "private",
    },
  ],
  ["list_channels", "GET", "/channels", {}, {}, null],
  [
    "list_conversation_comments",
    "GET",
    "/conversations/cnv_1/comments",
    {
      conversationId: "cnv_1",
    },
    {},
    null,
  ],
  [
    "add_comment",
    "POST",
    "/conversations/cnv_1/comments",
    { conversationId: "cnv_1", body: "Refund approved", is_pinned: true },
    {},
    { body: "Refund approved", is_pinned: true },
  ],
  ["list_tags", "GET", "/tags", { limit: 50, page_token: "tok" }, {
    limit: "50",
    page_token: "tok",
  }, null],
  [
    "create_tag",
    "POST",
    "/tags",
    { name: "refund", highlight: "red" },
    {},
    { name: "refund", highlight: "red" },
  ],
  [
    "add_conversation_tags",
    "POST",
    "/conversations/cnv_1/tags",
    { conversationId: "cnv_1", tag_ids: ["tag_1", "tag_2"] },
    {},
    { tag_ids: ["tag_1", "tag_2"] },
  ],
  [
    "remove_conversation_tags",
    "DELETE",
    "/conversations/cnv_1/tags",
    { conversationId: "cnv_1", tag_ids: ["tag_1"] },
    {},
    { tag_ids: ["tag_1"] },
  ],
  [
    "list_contacts",
    "GET",
    "/contacts",
    { updated_after: 1700000000, updated_before: 1800000000, sort_order: "desc" },
    {
      "q[updated_after]": "1700000000",
      "q[updated_before]": "1800000000",
      limit: "25",
      sort_order: "desc",
    },
    null,
  ],
  ["get_contact", "GET", "/contacts/crd_1", { contactId: "crd_1" }, {}, null],
  [
    "create_contact",
    "POST",
    "/contacts",
    { name: "Ada", handles: [{ handle: "ada@example.com", source: "email" }] },
    {},
    { name: "Ada", handles: [{ handle: "ada@example.com", source: "email" }] },
  ],
  [
    "update_contact",
    "PATCH",
    "/contacts/crd_1",
    { contactId: "crd_1", description: "VIP", custom_fields: { Plan: "Pro" } },
    {},
    { description: "VIP", custom_fields: { Plan: "Pro" } },
  ],
  [
    "list_contact_conversations",
    "GET",
    "/contacts/crd_1/conversations",
    { contactId: "crd_1", statuses: ["assigned"], page_token: "tok" },
    { "q[statuses]": "assigned", limit: "25", page_token: "tok" },
    null,
  ],
];

function execute(id: string, args: Record<string, unknown>) {
  const tool = spec(id);
  return executeLocalIntegrationEndpoint({
    connectorName: "front",
    toolId: tool.id!,
    endpoint: tool.endpoint!,
    args,
    authHeaders: {},
    allowedOrigin: ORIGIN,
    transport: () => {
      throw new Error("An invalid request must not reach Front");
    },
  });
}

const parameters = (id: string) =>
  toolDefinition({ ...spec(id), id: spec(id).id! }, spec(id).endpoint!, []).parameters as {
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };

describe("front high-priority operations", () => {
  for (const [id, method, path, args, query, body] of cases) {
    it(`executes ${id} with the provider request contract`, async () => {
      const tool = spec(id);
      assertExists(tool?.endpoint);
      const fixture = { id: "fixture" };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "front",
        toolId: tool.id!,
        endpoint: tool.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: ORIGIN,
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.origin, ORIGIN);
          assertEquals(url.pathname, path);
          assertEquals(request.init.method, method);
          assertEquals(Object.fromEntries(url.searchParams), query);
          assertEquals(request.init.body ? JSON.parse(request.init.body as string) : null, body);
          return Promise.resolve(Response.json(fixture));
        },
      });
      assertEquals(result, fixture);
    });
  }

  it("declares explicit kinds, with only the customer reply marked destructive", () => {
    for (const tool of connector.tools) {
      const plain = tool.requiresWrite ? "write" : "read";
      const expected = tool.id === "front__reply_to_conversation" ? "destructive" : plain;
      assertEquals(tool.kind, expected, tool.id);
      const annotations = toolDefinition({ ...tool, id: tool.id! }, tool.endpoint!, []).annotations;
      assertEquals(annotations?.readOnlyHint, !tool.requiresWrite, tool.id);
    }
  });

  it("keeps sending and scheduling out of the draft tool", () => {
    const names = Object.keys(parameters("create_draft").properties);
    for (const banned of ["options", "scheduled_at", "send_at", "attachments"]) {
      assertEquals(names.includes(banned), false, `create_draft exposes ${banned}`);
    }
    assertEquals([...parameters("create_draft").required ?? []].sort(), [
      "body",
      "channel_id",
      "conversationId",
    ]);
  });

  it("sends every requested contact conversation status as its own filter", async () => {
    const tool = spec("list_contact_conversations");
    await executeLocalIntegrationEndpoint({
      connectorName: "front",
      toolId: tool.id!,
      endpoint: tool.endpoint!,
      args: { contactId: "crd_1", statuses: ["assigned", "archived"] },
      authHeaders: {},
      allowedOrigin: ORIGIN,
      transport: (request) => {
        const url = new URL(request.url);
        assertEquals(url.searchParams.getAll("q[statuses]"), ["assigned", "archived"]);
        assertEquals(url.searchParams.has("q"), false);
        return Promise.resolve(Response.json({ _results: [] }));
      },
    });
  });

  it("shares a draft with teammates unless private is requested", async () => {
    const tool = spec("create_draft");
    await executeLocalIntegrationEndpoint({
      connectorName: "front",
      toolId: tool.id!,
      endpoint: tool.endpoint!,
      args: { conversationId: "cnv_1", body: "Thanks!", channel_id: "cha_1" },
      authHeaders: {},
      allowedOrigin: ORIGIN,
      transport: (request) => {
        assertEquals(JSON.parse(request.init.body as string), {
          body: "Thanks!",
          channel_id: "cha_1",
          mode: "shared",
        });
        return Promise.resolve(Response.json({ id: "msg_1" }));
      },
    });
  });

  it("rejects a draft without a channel before transport", async () => {
    await assertRejects(
      () => execute("create_draft", { conversationId: "cnv_1", body: "Thanks!" }),
      Error,
      "channel_id",
    );
  });

  it("rejects empty tag lists before transport", async () => {
    for (const id of ["add_conversation_tags", "remove_conversation_tags"]) {
      await assertRejects(
        () => execute(id, { conversationId: "cnv_1", tag_ids: [] }),
        Error,
        '"tag_ids" does not match its input schema',
      );
    }
  });

  it("requires a contact handle with a known source before transport", async () => {
    await assertRejects(
      () => execute("create_contact", { name: "Ada", handles: [] }),
      Error,
      '"handles" does not match its input schema',
    );
    await assertRejects(
      () =>
        execute("create_contact", {
          handles: [{ handle: "ada@example.com", source: "carrier-pigeon" }],
        }),
      Error,
      '"handles" does not match its input schema',
    );
  });

  it("retains contact IDs and pagination in a compacted historical result", () => {
    const contacts = [{ id: "crd_1", name: "Ada", description: "VIP", is_private: false }];
    const pagination = { next: `${ORIGIN}/contacts?page_token=next` };
    const messages: ProviderModelMessage[] = [
      { role: "user", content: "List contacts" },
      {
        role: "assistant",
        content: [{
          type: "tool-call",
          toolCallId: "contacts",
          toolName: "front__list_contacts",
          input: {},
        }],
      },
      {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: "contacts",
          toolName: "front__list_contacts",
          output: {
            type: "json",
            value: { _results: contacts, _pagination: pagination, debug: "x ".repeat(2000) },
          },
        }],
      },
      { role: "user", content: "Continue" },
    ];
    const masked = maskOldToolOutputs(messages)[2];
    if (masked?.role !== "tool" || masked.content[0]?.output.type !== "text") {
      throw new Error("Expected a compact historical tool result");
    }
    const summary = JSON.parse(masked.content[0].output.value);
    assertEquals(summary.contacts, contacts);
    assertEquals(summary._pagination, pagination);
    assertEquals(summary.debug, undefined);
  });
});
