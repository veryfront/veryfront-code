import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const whatsapp = connectors.find((connector) => connector.name === "whatsapp")!;
const origin = "https://graph.facebook.com";

function lookup(toolId: string, args: Record<string, unknown>, url: string, body: unknown) {
  const tool = whatsapp.tools.find((candidate) => candidate.id === toolId);
  assertExists(tool?.endpoint, toolId);
  assertEquals(
    toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations,
    { readOnlyHint: true, destructiveHint: false },
  );
  return executeLocalIntegrationEndpoint({
    connectorName: whatsapp.name,
    toolId,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: origin,
    transport: ({ url: requested, init }) => {
      assertEquals(init.method, "GET");
      assertEquals(String(requested), origin + "/v25.0/" + url);
      assertEquals(init.body, undefined);
      return Promise.resolve(Response.json(body));
    },
  });
}

describe("WhatsApp Business Cloud API", () => {
  it("classifies every tool", () => {
    assertEquals(
      Object.fromEntries(whatsapp.tools.map((tool) => [tool.id, [tool.kind, tool.requiresWrite]])),
      {
        whatsapp__send_text_message: ["destructive", true],
        whatsapp__send_template_message: ["destructive", true],
        whatsapp__send_media_message: ["destructive", true],
        whatsapp__get_media_url: ["read", false],
        whatsapp__update_business_profile: ["write", true],
        whatsapp__mark_message_read: ["write", true],
        whatsapp__get_business_profile: ["read", false],
        whatsapp__list_message_templates: ["read", false],
        whatsapp__list_phone_numbers: ["read", false],
        whatsapp__get_phone_number: ["read", false],
      },
    );
  });

  it("lists the phone numbers of a business account with its paging cursor", async () => {
    const page = {
      data: [{ id: "106540352242922", display_phone_number: "+1 555-0100" }],
      paging: { cursors: { after: "QVFI" } },
    };
    assertEquals(
      await lookup(
        "whatsapp__list_phone_numbers",
        { wabaId: "waba1", limit: 10, after: "QVFI" },
        "waba1/phone_numbers?limit=10&after=QVFI",
        page,
      ),
      page,
    );
  });

  it("gets a phone number by its ID", async () => {
    const number = { id: "106540352242922", verified_name: "Shop", quality_rating: "GREEN" };
    assertEquals(
      await lookup(
        "whatsapp__get_phone_number",
        { phoneNumberId: number.id, fields: "verified_name,quality_rating" },
        number.id + "?fields=verified_name%2Cquality_rating",
        number,
      ),
      number,
    );
  });
});
