import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

describe("Webex message context", () => {
  const webex = connectors.find((connector) => connector.name === "webex")!;

  it("keeps the existing grants and treats only sending as destructive", () => {
    assertEquals(webex.auth.scopes, [
      "spark:messages_read",
      "spark:messages_write",
      "spark:rooms_read",
      "spark:people_read",
    ]);
    assertEquals(
      Object.fromEntries(webex.tools.map((tool) => [tool.id, [tool.kind, tool.requiresWrite]])),
      {
        webex__list_rooms: ["read", false],
        webex__get_room: ["read", false],
        webex__list_messages: ["read", false],
        webex__get_message: ["read", false],
        webex__create_message: ["destructive", true],
        webex__get_my_details: ["read", false],
        webex__list_people: ["read", false],
        webex__get_person: ["read", false],
      },
    );
  });

  for (
    const [resource, path, details] of [
      ["message", "messages", { text: "Hello", roomId: "room1", personId: "person1" }],
      ["room", "rooms", { title: "Team" }],
      ["person", "people", { displayName: "Kai" }],
    ] as const
  ) {
    it(`gets a ${resource} by its required Webex ID`, async () => {
      const toolId = `webex__get_${resource}`;
      const tool = webex.tools.find((candidate) => candidate.id === toolId);
      assertExists(tool?.endpoint);
      const endpoint = tool.endpoint;
      const field = `${resource}Id`;
      const definition = toolDefinition({ ...tool, id: toolId }, endpoint, []);
      assertEquals(definition.annotations, { readOnlyHint: true, destructiveHint: false });
      assertEquals(definition.parameters.required, [field]);
      const fields = definition.parameters.properties as Record<string, { type: string }>;
      assertEquals(Object.keys(fields), [field]);
      assertEquals(fields[field]?.type, "string");

      const response = { id: "abc+/=", ...details };
      const execute = (args: Record<string, string>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "webex",
          toolId,
          endpoint,
          args,
          authHeaders: {},
          allowedOrigin: "https://webexapis.com",
          transport: (request) => {
            assertEquals(request.init.method, "GET");
            assertEquals(request.url.toString(), `https://webexapis.com/v1/${path}/abc%2B%2F%3D`);
            assertEquals(request.init.body, undefined);
            return Promise.resolve(Response.json(response));
          },
        });

      await assertRejects(() => execute({}), Error, `"${field}" is required`);
      assertEquals(await execute({ [field]: response.id }), response);
    });
  }
});
