import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Contract: https://developers.fathom.ai/api-reference/openapi.yaml
const cases = [
  ["list_meeting_types", "GET", "/meeting_types", { cursor: "next" }, undefined, "read"],
  [
    "list_users",
    "GET",
    "/users",
    {
      cursor: "next",
      team: "Support",
      status: "active",
      settings_access: "team_admin",
    },
    undefined,
    "read",
  ],
  [
    "request_recording_download",
    "POST",
    "/recordings/42/download",
    { recordingId: 42 },
    undefined,
    "write",
  ],
  [
    "get_recording_download",
    "GET",
    "/recordings/42/downloads/dl_fixture",
    {
      recordingId: 42,
      downloadId: "dl_fixture",
    },
    undefined,
    "read",
  ],
  ["create_webhook", "POST", "/webhooks", {
    destination_url: "https://example.com/webhook",
    triggered_for: ["my_recordings"],
    include_transcript: true,
  }, {
    destination_url: "https://example.com/webhook",
    triggered_for: ["my_recordings"],
    include_summary: true,
    include_transcript: true,
  }, "destructive"],
  [
    "delete_webhook",
    "DELETE",
    "/webhooks/wh_fixture",
    { webhookId: "wh_fixture" },
    undefined,
    "destructive",
  ],
] as const;

describe("Fathom remaining API operations", () => {
  const connector = connectors.find((c) => c.name === "fathom")!;
  for (const [id, method, path, args, body, kind] of cases) {
    it(`executes ${id} with the provider contract and preserves responses`, async () => {
      const spec = connector.tools.find((t) => t.id === `fathom__${id}`);
      assertExists(spec?.endpoint);
      assertEquals(spec.kind, kind);
      assertEquals(spec.requiresWrite, method !== "GET");
      const fixture = {
        items: [{ id: "fixture" }],
        next_cursor: "later",
        download_id: "dl_fixture",
        status: "pending",
      };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "fathom",
        toolId: spec.id!,
        endpoint: spec.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://api.fathom.ai",
        transport: (request) => {
          const url = new URL(request.url);
          assertEquals(url.pathname, `/external/v1${path}`);
          assertEquals(request.init.method, method);
          const query = Object.fromEntries(url.searchParams);
          assertEquals(
            query,
            Object.fromEntries(
              Object.entries(args).filter(([key]) =>
                ["cursor", "team", "status", "settings_access"].includes(key)
              ),
            ),
          );
          assertEquals(
            request.init.body ? JSON.parse(request.init.body as string) : undefined,
            body,
          );
          return Promise.resolve(
            method === "DELETE"
              ? new Response(null, { status: 204 })
              : Response.json(fixture, { status: id === "request_recording_download" ? 202 : 200 }),
          );
        },
      });
      assertEquals(result, method === "DELETE" ? null : fixture);
    });
  }
  it("rejects missing required identifiers and webhook inputs before transport", async () => {
    for (const [id, , , args] of cases) {
      const spec = connector.tools.find((t) => t.id === `fathom__${id}`)!;
      assertExists(spec?.endpoint);
      const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint, []);
      const requiredById: Record<string, string[]> = {
        create_webhook: ["destination_url", "triggered_for"],
        get_recording_download: ["recordingId", "downloadId"],
        request_recording_download: ["recordingId"],
        delete_webhook: ["webhookId"],
      };
      const required = requiredById[id] ?? [];
      assertEquals(definition.parameters.required ?? [], required);
      for (const name of required) {
        const incomplete: Record<string, unknown> = { ...args };
        delete incomplete[name];
        let sent = false;
        await assertRejects(() =>
          executeLocalIntegrationEndpoint({
            connectorName: "fathom",
            toolId: spec.id!,
            endpoint: spec.endpoint!,
            args: incomplete,
            authHeaders: {},
            allowedOrigin: "https://api.fathom.ai",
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
  it("keeps webhook summaries enabled even when a caller disables them", async () => {
    const spec = connector.tools.find((t) => t.id === "fathom__create_webhook")!;
    assertExists(spec?.endpoint);
    const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint, []);
    assertEquals("include_summary" in definition.parameters.properties!, false);
    assertExists((definition.parameters.properties!.triggered_for as { items?: unknown }).items);
    await executeLocalIntegrationEndpoint({
      connectorName: "fathom",
      toolId: spec.id!,
      endpoint: spec.endpoint,
      args: {
        destination_url: "https://example.com/webhook",
        triggered_for: ["my_recordings"],
        include_summary: false,
      },
      authHeaders: {},
      allowedOrigin: "https://api.fathom.ai",
      transport: (request) => {
        assertEquals(JSON.parse(request.init.body as string), {
          destination_url: "https://example.com/webhook",
          triggered_for: ["my_recordings"],
          include_summary: true,
        });
        return Promise.resolve(Response.json({ id: "wh_fixture" }, { status: 201 }));
      },
    });
  });
  it("rejects callback destinations on polling-only download requests", async () => {
    const spec = connector.tools.find((t) => t.id === "fathom__request_recording_download")!;
    assertExists(spec?.endpoint);
    const definition = toolDefinition({ ...spec, id: spec.id! }, spec.endpoint, []);
    assertEquals("destination_url" in definition.parameters.properties!, false);
    let sent = false;
    await assertRejects(() =>
      executeLocalIntegrationEndpoint({
        connectorName: "fathom",
        toolId: spec.id!,
        endpoint: spec.endpoint!,
        args: { recordingId: 42, destination_url: "https://example.com/ignored" },
        authHeaders: {},
        allowedOrigin: "https://api.fathom.ai",
        transport: () => {
          sent = true;
          return Promise.resolve(Response.json({}));
        },
      })
    );
    assertEquals(sent, false);
  });
  it("classifies existing tools as reads and preserves their inputs", () => {
    for (
      const id of [
        "list_meetings",
        "get_transcript",
        "get_summary",
        "list_teams",
        "list_team_members",
      ]
    ) {
      const spec = connector.tools.find((t) => t.id === `fathom__${id}`)!;
      assertEquals(spec.kind, "read");
      assertEquals(spec.requiresWrite, false);
    }
    assertEquals(connector.tools.length, 11);
  });
});
