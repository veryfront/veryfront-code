import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getConnector } from "./index.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";

describe("Outlook folder tree and meeting cancellation", () => {
  it("lists own-mailbox child folders with hidden-folder and paging options", async () => {
    const tool = getConnector("outlook")?.tools.find((t) => t.id === "outlook__list_child_folders");
    assertExists(tool?.endpoint);
    assertEquals(tool.requiresWrite, false);
    assertEquals(tool.kind, "read");
    const result = await executeLocalIntegrationEndpoint({
      connectorName: "outlook",
      toolId: tool.id!,
      endpoint: tool.endpoint,
      args: { folderId: "parent/id", includeHiddenFolders: true, $top: 10, $skip: 20 },
      authHeaders: {},
      allowedOrigin: "https://graph.microsoft.com",
      transport: (request) => {
        assertEquals(request.init.method, "GET");
        assertEquals(request.url.pathname, "/v1.0/me/mailFolders/parent%2Fid/childFolders");
        assertEquals(request.url.searchParams.get("includeHiddenFolders"), "true");
        assertEquals(request.url.searchParams.get("$top"), "10");
        assertEquals(request.url.searchParams.get("$skip"), "20");
        return Promise.resolve(Response.json({
          value: [{ id: "child" }],
          "@odata.nextLink":
            "https://graph.microsoft.com/v1.0/me/mailFolders/parent%2Fid/childFolders?$skip=30",
        }));
      },
    });
    assertEquals(result, {
      value: [{ id: "child" }],
      "@odata.nextLink":
        "https://graph.microsoft.com/v1.0/me/mailFolders/parent%2Fid/childFolders?$skip=30",
    });
  });

  for (
    const [id, args, suffix, body, kind, status] of [
      [
        "create_child_folder",
        { folderId: "inbox", displayName: "Finance", isHidden: true },
        "mailFolders/inbox/childFolders",
        { displayName: "Finance", isHidden: true },
        "write",
        201,
      ],
      [
        "copy_folder",
        { folderId: "inbox", destinationId: "archive" },
        "mailFolders/inbox/copy",
        { destinationId: "archive" },
        "write",
        200,
      ],
      [
        "cancel_event",
        { eventId: "meeting/id", comment: "Rescheduling" },
        "events/meeting%2Fid/cancel",
        { comment: "Rescheduling" },
        "destructive",
        202,
      ],
    ] as const
  ) {
    it(`executes ${id} with the documented Graph method, body and kind`, async () => {
      const tool = getConnector("outlook")?.tools.find((t) => t.id === `outlook__${id}`);
      assertExists(tool?.endpoint);
      assertEquals(tool.requiresWrite, true);
      assertEquals(tool.kind, kind);
      const result = await executeLocalIntegrationEndpoint({
        connectorName: "outlook",
        toolId: tool.id!,
        endpoint: tool.endpoint,
        args,
        authHeaders: {},
        allowedOrigin: "https://graph.microsoft.com",
        transport: (request) => {
          assertEquals(request.init.method, "POST");
          assertEquals(request.url.href, `https://graph.microsoft.com/v1.0/me/${suffix}`);
          assertEquals(JSON.parse(request.init.body as string), body);
          return Promise.resolve(
            status === 202
              ? new Response(null, { status })
              : Response.json({ id: "result" }, { status }),
          );
        },
      });
      assertEquals(result, status === 202 ? null : { id: "result" });
    });
  }
});
