import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";

const connector = connectors.find((c) => c.name === "onedrive")!;
function tool(name: string) {
  const result = connector.tools.find((t) => t.id === `onedrive__${name}`);
  assertExists(result, `Missing OneDrive tool ${name}`);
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
    connectorName: "onedrive",
    toolId: definition.id!,
    endpoint: definition.endpoint!,
    requiresWrite: definition.requiresWrite,
    args,
    authHeaders: {},
    allowedOrigin: "https://graph.microsoft.com",
    transport: (request) => {
      sent = { url: new URL(request.url), init: request.init };
      return Promise.resolve(
        status === 202 ? new Response(null, { status }) : Response.json({ value: [] }),
      );
    },
  });
  assertExists(sent);
  check(sent.url, sent.init);
  return result;
}

describe("OneDrive folder and workbook coverage", () => {
  it("publishes folder and workbook operations with explicit kinds", () => {
    for (
      const name of [
        "list_folder_children",
        "list_permissions",
        "get_permission",
        "list_worksheets",
        "get_range",
        "get_used_range",
        "list_tables",
        "list_table_rows",
      ]
    ) {
      assertEquals(tool(name).kind, "read");
      assertEquals(tool(name).requiresWrite, false);
    }
    for (
      const name of [
        "copy_item",
        "move_item",
        "rename_item",
        "update_range",
        "create_table",
        "add_table_rows",
        "update_table_row",
        "create_workbook_session",
        "close_workbook_session",
      ]
    ) {
      assertEquals(tool(name).kind, "write");
      assertEquals(tool(name).requiresWrite, true);
    }
  });
  it("does not add sharing mutations", () => {
    for (
      const name of [
        "create_link",
        "invite",
        "update_permission",
        "delete_permission",
      ]
    ) {
      assertEquals(connector.tools.some((t) => t.id === `onedrive__${name}`), false);
    }
  });
  it("escapes quoted worksheet addresses as OData literals in both range tools", async () => {
    for (const name of ["get_range", "update_range"]) {
      await request(name, {
        itemId: "book",
        worksheetId: "sheet",
        address: "'Sales Q1'!A1:B2",
        ...(name === "update_range" ? { values: [[1, 2]] } : {}),
      }, (url) => {
        assertEquals(
          decodeURIComponent(url.pathname),
          "/v1.0/me/drive/items/book/workbook/worksheets/sheet/range(address='''Sales Q1''!A1:B2')",
        );
      });
    }
  });
  it("normalizes encoded continuation tokens for every paginated collection", async () => {
    const paginated = connector.tools.filter((t) => t.endpoint?.params?.["$skiptoken"]);
    assertEquals(paginated.map((t) => t.id).sort(), [
      "onedrive__list_folder_children",
      "onedrive__list_permissions",
    ]);
    for (const definition of paginated) {
      const identifiers = Object.fromEntries(
        Object.entries(definition.endpoint!.params!)
          .filter(([, param]) => param.in === "path")
          .map(([name]) => [name, "fixture"]),
      );
      await request(definition.id!.slice("onedrive__".length), {
        ...identifiers,
        "$skiptoken": "Paged%3DTRUE%26p_ID%3D25%2Bnext",
      }, (url) => {
        assertEquals(url.searchParams.get("$skiptoken"), "Paged=TRUE&p_ID=25+next");
        assertEquals(url.searchParams.has("p_ID"), false);
      });
    }
  });
  it("addresses a nested folder and workbook range", async () => {
    await request(
      "list_folder_children",
      { itemId: "folder/space here" },
      (url) => assertEquals(url.pathname, "/v1.0/me/drive/items/folder%2Fspace%20here/children"),
    );
    await request("update_range", {
      itemId: "book",
      worksheetId: "Sheet1",
      address: "A1:B2",
      values: [[1, 2], [3, 4]],
    }, (url, init) => {
      assertEquals(
        decodeURIComponent(url.pathname),
        "/v1.0/me/drive/items/book/workbook/worksheets/Sheet1/range(address='A1:B2')",
      );
      assertEquals(JSON.parse(init.body as string), { values: [[1, 2], [3, 4]] });
    });
  });
  it("creates and closes workbook sessions using the Graph session header", async () => {
    await request(
      "create_workbook_session",
      { itemId: "book", persistChanges: false },
      (url, init) => {
        assertEquals(url.pathname, "/v1.0/me/drive/items/book/workbook/createSession");
        assertEquals(JSON.parse(String(init.body)), { persistChanges: false });
      },
    );
    await request(
      "close_workbook_session",
      { itemId: "book", sessionId: "session" },
      (url, init) => {
        assertEquals(url.pathname, "/v1.0/me/drive/items/book/workbook/closeSession");
        assertEquals(new Headers(init.headers).get("workbook-session-id"), "session");
      },
    );
  });
  it("forwards workbook session headers on reads and writes", async () => {
    for (const name of ["get_range", "update_range"]) {
      await request(name, {
        itemId: "book",
        worksheetId: "sheet",
        address: "A1",
        sessionId: "session",
        ...(name === "update_range" ? { values: [[1]] } : {}),
      }, (_url, init) => {
        assertEquals(new Headers(init.headers).get("workbook-session-id"), "session");
      });
    }
  });
  it("copies to a destination folder without enabling conflict replacement", async () => {
    await request("copy_item", {
      itemId: "source/file",
      parentReference: { id: "folder", driveId: "drive" },
      name: "Copy.xlsx",
    }, (url, init) => {
      assertEquals(url.pathname, "/v1.0/me/drive/items/source%2Ffile/copy");
      assertEquals(url.search, "");
      assertEquals(init.method, "POST");
      assertEquals(JSON.parse(String(init.body)), {
        parentReference: { id: "folder", driveId: "drive" },
        name: "Copy.xlsx",
      });
    }, 202);
  });
  it("moves and renames without changing unrelated metadata", async () => {
    await request(
      "move_item",
      { itemId: "file", parentReference: { id: "folder" } },
      (url, init) => {
        assertEquals(url.pathname, "/v1.0/me/drive/items/file");
        assertEquals(init.method, "PATCH");
        assertEquals(JSON.parse(String(init.body)), { parentReference: { id: "folder" } });
      },
    );
    await request("rename_item", { itemId: "file", name: "Report.xlsx" }, (_url, init) => {
      assertEquals(JSON.parse(String(init.body)), { name: "Report.xlsx" });
    });
  });
  it("appends rows with an insertion index", async () => {
    await request("add_table_rows", {
      itemId: "book",
      tableId: "table",
      values: [[1, "two"]],
      index: 0,
    }, (url, init) => {
      assertEquals(url.pathname, "/v1.0/me/drive/items/book/workbook/tables/table/rows/add");
      assertEquals(JSON.parse(String(init.body)), { values: [[1, "two"]], index: 0 });
    });
  });
  it("encodes used-range filtering as a Graph function argument", async () => {
    for (const valuesOnly of [true, false]) {
      await request(
        "get_used_range",
        { itemId: "book", worksheetId: "sheet", valuesOnly },
        (url) => {
          assertEquals(
            url.pathname,
            `/v1.0/me/drive/items/book/workbook/worksheets/sheet/usedRange(valuesOnly=${valuesOnly})`,
          );
          assertEquals(url.search, "");
        },
      );
    }
    await request("get_used_range", { itemId: "book", worksheetId: "sheet" }, (url) => {
      assertEquals(url.pathname.endsWith("usedRange(valuesOnly=false)"), true);
    });
  });
  it("refuses missing required identifiers before transport", async () => {
    await assertRejects(() =>
      request("list_folder_children", {}, () => {
        throw new Error("must not send");
      })
    );
  });
});
