import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contracts: https://core.telegram.org/bots/api#getchat and linked read methods.
const cases = [
  ["get_chat", "getChat", { chat_id: "@test_channel" }, {
    id: -10042,
    type: "channel",
    title: "Test",
  }],
  ["get_chat_member", "getChatMember", { chat_id: "-10042", user_id: 42 }, {
    status: "member",
    user: { id: 42, is_bot: false, first_name: "Test" },
  }],
  ["get_chat_administrators", "getChatAdministrators", { chat_id: "-10042", return_bots: true }, [
    { status: "administrator", user: { id: 42, is_bot: true, first_name: "Test bot" } },
  ]],
  ["get_chat_member_count", "getChatMemberCount", { chat_id: "-10042" }, 7],
  ["get_file", "getFile", { file_id: "test_file" }, {
    file_id: "test_file",
    file_unique_id: "test_unique",
    file_size: 42,
    file_path: "documents/test.txt",
  }],
] as const;

describe("Telegram high-priority reads", () => {
  const connector = connectors.find((c) => c.name === "telegram")!;
  for (const [id, method, args, data] of cases) {
    it(`executes ${id} with the provider query and preserves its response`, async () => {
      const spec = connector.tools.find((t) => t.id === `telegram__${id}`);
      assertExists(spec?.endpoint);
      assertEquals(spec.kind, "read");
      assertEquals(spec.requiresWrite, false);
      assertEquals(spec.endpoint.url, `https://api.telegram.org/bot{{auth.token}}/${method}`);
      const schema = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint, []).parameters;
      for (const name of Object.keys(args)) {
        assertExists((schema.properties as Record<string, unknown>)[name]);
      }
      const fixture = { ok: true, result: data };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "telegram",
        toolId: spec.id!,
        endpoint: {
          ...spec.endpoint,
          url: spec.endpoint.url.replace("{{auth.token}}", "test-token"),
        },
        args,
        authHeaders: {},
        allowedOrigin: "https://api.telegram.org",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, `/bottest-token/${method}`);
          assertEquals(request.init.method, "GET");
          assertEquals(request.init.body, undefined);
          assertEquals([...url.searchParams.keys()].sort(), Object.keys(args).sort());
          for (const [name, value] of Object.entries(args)) {
            assertEquals(url.searchParams.get(name), String(value));
          }
          return Promise.resolve(Response.json(fixture));
        },
      });
      assertEquals(result, fixture);
    });
    it(`requires the provider identifiers for ${id} before sending a request`, async () => {
      const spec = connector.tools.find((t) => t.id === `telegram__${id}`);
      assertExists(spec?.endpoint);
      const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint, []);
      let required = ["chat_id"];
      if (id === "get_file") required = ["file_id"];
      if (id === "get_chat_member") required = ["chat_id", "user_id"];
      assertEquals(definition.parameters.required, required);
      for (const name of required) {
        const incomplete: Record<string, unknown> = { ...args };
        delete incomplete[name];
        await assertRejects(() =>
          executeLocalIntegrationEndpoint({
            connectorName: "telegram",
            toolId: spec.id!,
            endpoint: {
              ...spec.endpoint!,
              url: spec.endpoint!.url.replace("{{auth.token}}", "test-token"),
            },
            args: incomplete,
            authHeaders: {},
            allowedOrigin: "https://api.telegram.org",
            transport: () => Promise.resolve(Response.json({ ok: true, result: {} })),
          })
        );
      }
    });
  }
});
