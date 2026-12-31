import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

describe("Twilio catalog", () => {
  const twilio = connectors.find((connector) => connector.name === "twilio")!;

  it("classifies both outbound sends as destructive and all lookups as reads", () => {
    for (const tool of twilio.tools) {
      const sends = tool.id === "twilio__send_sms" || tool.id === "twilio__send_whatsapp";
      assertEquals(tool.kind, sends ? "destructive" : "read", tool.id);
      assertEquals(tool.requiresWrite, sends, tool.id);
    }
  });

  const content = twilio.tools.find((tool) => tool.id === "twilio__list_content_templates");

  it("exposes optional pagination without requiring a phone number or account path", () => {
    assertExists(content?.endpoint);
    const definition = toolDefinition({ ...content, id: content.id! }, content.endpoint, []);
    assertEquals(definition.annotations, { readOnlyHint: true, destructiveHint: false });
    const schema = definition.parameters;
    assertEquals(schema.required ?? [], []);
    const fields = schema.properties as Record<string, { type: string }>;
    assertEquals(Object.keys(fields).sort(), ["page", "page_size", "page_token"]);
    assertEquals(fields.page_size.type, "number");
    assertEquals(fields.page.type, "number");
    assertEquals(fields.page_token.type, "string");
  });

  for (
    const { name, args, query } of [
      { name: "first", args: {}, query: {} },
      {
        name: "next",
        args: { page_size: 10, page: 1, page_token: "PT+a/b=" },
        query: { PageSize: "10", Page: "1", PageToken: "PT+a/b=" },
      },
    ]
  ) {
    it(`fetches the ${name} template page and preserves content SIDs and pagination`, async () => {
      assertExists(content?.endpoint);
      const fixture = {
        contents: [{ sid: "HX0123456789abcdef0123456789abcdef", friendly_name: "order_update" }],
        meta: { next_page_url: "https://content.twilio.com/v1/Content?Page=2&PageToken=PTnext" },
      };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "twilio",
        toolId: content.id!,
        endpoint: content.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://content.twilio.com",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.origin, "https://content.twilio.com");
          assertEquals(url.pathname, "/v1/Content");
          assertEquals(request.init.method, "GET");
          assertEquals(request.init.body, undefined);
          assertEquals(Object.fromEntries(url.searchParams), query);
          return Promise.resolve(Response.json(fixture));
        },
      });
      assertEquals(result, fixture);
    });
  }
});
