import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { sharePointConfig } from "../oauth/providers/microsoft.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";

const connector = connectors.find((c) => c.name === "sharepoint")!;
function tool(name: string) {
  const result = connector.tools.find((t) => t.id === `sharepoint__${name}`);
  assertExists(result, `Missing SharePoint tool ${name}`);
  return result;
}
async function request(
  name: string,
  args: Record<string, unknown>,
  check: (url: URL, init: RequestInit) => void,
  status = 200,
) {
  const definition = tool(name);
  let sent: { url: URL; init: RequestInit } | undefined;
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "sharepoint",
    toolId: definition.id!,
    endpoint: definition.endpoint!,
    requiresWrite: definition.requiresWrite,
    args,
    authHeaders: {},
    allowedOrigin: "https://graph.microsoft.com",
    transport: (request) => {
      sent = { url: new URL(request.url), init: request.init };
      return Promise.resolve(
        status === 204 || status === 202
          ? new Response(null, { status })
          : Response.json({ value: [] }),
      );
    },
  });
  assertExists(sent);
  check(sent.url, sent.init);
  return result;
}

describe("SharePoint high-priority coverage", () => {
  it("publishes every high-priority operation with its catalog kind", () => {
    for (
      const name of [
        "list_lists",
        "get_list",
        "list_columns",
        "list_list_items",
        "get_list_item",
        "list_drives",
        "list_folder_children",
        "list_permissions",
        "list_worksheets",
        "get_range",
        "list_tables",
        "list_table_rows",
      ]
    ) {
      assertEquals(tool(name).kind, "read");
      assertEquals(tool(name).requiresWrite, false);
    }
    for (
      const name of [
        "create_list_item",
        "update_list_item",
        "create_folder",
        "move_item",
        "rename_item",
        "copy_item",
        "update_range",
        "create_table",
        "add_table_rows",
        "update_table_row",
      ]
    ) {
      assertEquals(tool(name).kind, "write");
      assertEquals(tool(name).requiresWrite, true);
    }
    for (
      const name of [
        "delete_list_item",
        "create_link",
        "invite",
        "update_permission",
        "delete_permission",
      ]
    ) {
      assertEquals(tool(name).kind, "destructive");
      assertEquals(tool(name).requiresWrite, true);
    }
  });
  it("reads selected list fields with a filter and preserves the Graph response envelope", async () => {
    assertEquals(
      await request("list_list_items", {
        siteId: "site",
        listId: "list",
        "$expand": "fields($select=Title,Status)",
        "$filter": "fields/Status eq 'Open'",
        "$top": 20,
      }, (url, init) => {
        assertEquals(url.pathname, "/v1.0/sites/site/lists/list/items");
        assertEquals(url.searchParams.get("$expand"), "fields($select=Title,Status)");
        assertEquals(url.searchParams.get("$filter"), "fields/Status eq 'Open'");
        assertEquals(init.method, "GET");
      }),
      { value: [] },
    );
  });
  it("escapes quoted worksheet addresses as OData literals in both range tools", async () => {
    for (const name of ["get_range", "update_range"]) {
      await request(name, {
        driveId: "library",
        itemId: "book",
        worksheetId: "sheet",
        address: "'Sales Q1'!A1:B2",
        ...(name === "update_range" ? { values: [[1, 2]] } : {}),
      }, (url) => {
        assertEquals(
          decodeURIComponent(url.pathname),
          "/v1.0/drives/library/items/book/workbook/worksheets/sheet/range(address='''Sales Q1''!A1:B2')",
        );
      });
    }
  });
  it("normalizes encoded continuation tokens for every paginated collection", async () => {
    const paginated = connector.tools.filter((t) => t.endpoint?.params?.["$skiptoken"]);
    assertEquals(paginated.length, 7);
    for (const definition of paginated) {
      const identifiers = Object.fromEntries(
        Object.entries(definition.endpoint!.params!)
          .filter(([, param]) => param.in === "path")
          .map(([name]) => [name, "fixture"]),
      );
      await request(definition.id!.slice("sharepoint__".length), {
        ...identifiers,
        "$skiptoken": "Paged%3DTRUE%26p_ID%3D25%2Bnext",
      }, (url) => {
        assertEquals(url.searchParams.get("$skiptoken"), "Paged=TRUE&p_ID=25+next");
        assertEquals(url.searchParams.has("p_ID"), false);
      });
    }
  });
  it("wraps creates in fields but sends updates as a flat fieldValueSet", async () => {
    for (const name of ["create_list_item", "update_list_item"]) {
      await request(name, {
        siteId: "site",
        listId: "list",
        ...(name === "update_list_item" ? { itemId: "item" } : {}),
        fields: { Title: "Request", Count: 3 },
      }, (url, init) => {
        assertEquals(init.method, name === "create_list_item" ? "POST" : "PATCH");
        assertEquals(url.pathname.endsWith("/fields"), name === "update_list_item");
        assertEquals(
          JSON.parse(init.body as string),
          name === "create_list_item"
            ? { fields: { Title: "Request", Count: 3 } }
            : { Title: "Request", Count: 3 },
        );
      });
    }
  });
  it("accepts a no-content delete and asynchronous copy without JSON parsing", async () => {
    await request(
      "delete_list_item",
      { siteId: "site", listId: "list", itemId: "item" },
      (_url, init) => assertEquals(init.method, "DELETE"),
      204,
    );
    await request("copy_item", {
      driveId: "drive",
      itemId: "item",
      parentReference: { driveId: "other", id: "folder" },
    }, (url, init) => {
      assertEquals(url.pathname, "/v1.0/drives/drive/items/item/copy");
      assertEquals(JSON.parse(init.body as string), {
        parentReference: { driveId: "other", id: "folder" },
      });
    }, 202);
  });
  it("addresses a chosen library folder and workbook range", async () => {
    await request(
      "list_folder_children",
      { driveId: "library", itemId: "folder" },
      (url) => assertEquals(url.pathname, "/v1.0/drives/library/items/folder/children"),
    );
    await request("update_range", {
      driveId: "library",
      itemId: "book",
      worksheetId: "Sheet1",
      address: "A1:B2",
      values: [[1, 2], [3, 4]],
    }, (url, init) => {
      assertEquals(
        decodeURIComponent(url.pathname),
        "/v1.0/drives/library/items/book/workbook/worksheets/Sheet1/range(address='A1:B2')",
      );
      assertEquals(JSON.parse(init.body as string), { values: [[1, 2], [3, 4]] });
    });
  });
  it("sends permission mutations to the chosen drive without changing their risk kind", async () => {
    await request("invite", {
      driveId: "library",
      itemId: "document",
      recipients: [{ email: "person@example.com" }],
      roles: ["read"],
    }, (url, init) => {
      assertEquals(url.pathname, "/v1.0/drives/library/items/document/invite");
      assertEquals(JSON.parse(init.body as string), {
        recipients: [{ email: "person@example.com" }],
        roles: ["read"],
        requireSignIn: true,
        sendInvitation: true,
      });
    });
    await request("delete_permission", {
      driveId: "library",
      itemId: "document",
      permissionId: "permission",
    }, (url, init) => {
      assertEquals(url.pathname, "/v1.0/drives/library/items/document/permissions/permission");
      assertEquals(init.method, "DELETE");
    }, 204);
  });
  it("creates a folder with the Graph folder facet", async () => {
    await request(
      "create_folder",
      { driveId: "library", itemId: "parent", name: "Project" },
      (url, init) => {
        assertEquals(url.pathname, "/v1.0/drives/library/items/parent/children");
        assertEquals(JSON.parse(init.body as string), { name: "Project", folder: {} });
      },
    );
  });
  it("requests the delegated workbook scope in both OAuth configurations", () => {
    assertEquals(connector.auth.scopes?.includes("Files.ReadWrite"), true);
    assertEquals(sharePointConfig.defaultScopes?.includes("Files.ReadWrite"), true);
  });
  it("refuses missing required identifiers before transport", async () => {
    await assertRejects(() =>
      request("list_list_items", { siteId: "site" }, () => {
        throw new Error("must not send");
      })
    );
  });
});
