import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://raw.githubusercontent.com/discord/discord-api-spec/main/specs/openapi.json
const cases = [
  ["get_channel", "/channels/123", { channelId: "123" }, {}],
  ["get_message", "/channels/123/messages/456", { channelId: "123", messageId: "456" }, {}],
  ["get_guild", "/guilds/123", { guildId: "123", with_counts: true }, { with_counts: "true" }],
  ["list_guild_roles", "/guilds/123/roles", { guildId: "123" }, {}],
  ["list_guild_members", "/guilds/123/members", { guildId: "123", limit: 50, after: "456" }, {
    limit: "50",
    after: "456",
  }],
  ["get_guild_member", "/guilds/123/members/456", { guildId: "123", userId: "456" }, {}],
  ["search_guild_messages", "/guilds/123/messages/search", {
    guildId: "123",
    content: "release & bugs",
    limit: 25,
    offset: 25,
    min_id: "456",
    max_id: "789",
    pinned: false,
    include_nsfw: false,
    sort_by: "timestamp",
    sort_order: "desc",
    slop: 0,
  }, {
    content: "release & bugs",
    limit: "25",
    offset: "25",
    min_id: "456",
    max_id: "789",
    pinned: "false",
    include_nsfw: "false",
    sort_by: "timestamp",
    sort_order: "desc",
    slop: "0",
  }],
] as const;

describe("Discord high-priority reads", () => {
  const connector = connectors.find((c) => c.name === "discord")!;
  for (const [id, path, args, query] of cases) {
    it(`executes ${id} with the provider contract and preserves responses`, async () => {
      const spec = connector.tools.find((t) => t.id === `discord__${id}`);
      assertExists(spec?.endpoint);
      assertEquals(spec.kind, "read");
      assertEquals(spec.requiresWrite, false);
      const fixture = id === "search_guild_messages"
        ? {
          total_results: 2,
          messages: [[{ id: "789", content: "fixture" }]],
          search_id: "fixture",
        }
        : { id: "789", roles: ["456"], content: "fixture" };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "discord",
        toolId: spec.id!,
        endpoint: spec.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://discord.com",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, `/api/v10${path}`);
          assertEquals(request.init.method, "GET");
          assertEquals(Object.fromEntries(url.searchParams), query);
          assertEquals(request.init.body, undefined);
          return Promise.resolve(Response.json(fixture, { status: 200 }));
        },
      });
      assertEquals(result, fixture);
    });
  }
  it("defaults member pages to 100 and preserves search indexing replies", async () => {
    const members = connector.tools.find((t) => t.id === "discord__list_guild_members")!;
    const definition = toolDefinition({ ...members, id: members.id! }, members.endpoint!, []);
    assertEquals((definition.parameters.properties!.limit as { default?: number }).default, 100);
    await executeLocalIntegrationEndpoint({
      connectorName: "discord",
      toolId: members.id!,
      endpoint: members.endpoint!,
      args: { guildId: "123" },
      authHeaders: {},
      allowedOrigin: "https://discord.com",
      transport: (request) => {
        assertEquals(new URL(request.url).searchParams.get("limit"), "100");
        return Promise.resolve(Response.json([]));
      },
    });
    const search = connector.tools.find((t) => t.id === "discord__search_guild_messages")!;
    assertEquals(search.description.includes("retry_after"), true);
    const fixture = {
      message: "Index not ready",
      code: 110000,
      documents_indexed: 0,
      retry_after: 2,
    };
    const result = await executeLocalIntegrationEndpoint({
      connectorName: "discord",
      toolId: search.id!,
      endpoint: search.endpoint!,
      args: { guildId: "123" },
      authHeaders: {},
      allowedOrigin: "https://discord.com",
      transport: () => Promise.resolve(Response.json(fixture, { status: 202 })),
    });
    assertEquals(result, fixture);
  });
  it("rejects missing path identifiers before sending a request", async () => {
    for (const [id, , args] of cases) {
      const spec = connector.tools.find((t) => t.id === `discord__${id}`)!;
      assertExists(spec?.endpoint);
      for (const name of Object.keys(args).filter((key) => key.endsWith("Id"))) {
        const incomplete: Record<string, unknown> = { ...args };
        delete incomplete[name];
        let sent = false;
        await assertRejects(() =>
          executeLocalIntegrationEndpoint({
            connectorName: "discord",
            toolId: spec.id!,
            endpoint: spec.endpoint!,
            args: incomplete,
            authHeaders: {},
            allowedOrigin: "https://discord.com",
            transport: () => {
              sent = true;
              return Promise.resolve(Response.json({}));
            },
          })
        );
        assertEquals(sent, false);
      }
    }
  });
  it("declares explicit kinds for all tools and valid read schemas", () => {
    assertEquals(connector.tools.length, 17);
    for (const spec of connector.tools) {
      assertEquals(spec.kind, spec.requiresWrite ? "destructive" : "read");
    }
    for (const [id] of cases) {
      const spec = connector.tools.find((t) => t.id === `discord__${id}`)!;
      assertExists(spec?.endpoint);
      const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint, []);
      const requiredById: Record<string, string[]> = {
        get_message: ["channelId", "messageId"],
        get_channel: ["channelId"],
        get_guild_member: ["guildId", "userId"],
      };
      assertEquals(definition.parameters.required, requiredById[id] ?? ["guildId"]);
    }
  });
});
