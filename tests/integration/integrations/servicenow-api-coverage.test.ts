import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";
import type { IntegrationToolMeta } from "#veryfront/integrations/schema.ts";

type ServiceNowEndpoint = NonNullable<IntegrationToolMeta["endpoint"]>;

const INSTANCE = "example.service-now.com";
const ORIGIN = `https://${INSTANCE}`;
const SYS_ID = "0123456789abcdef0123456789abcdef";

const servicenow = connectors.find((connector) => connector.name === "servicenow");

function serviceNowTool(toolId: string) {
  const tool = servicenow?.tools.find((item) => item.id === toolId);
  assert(tool, `${toolId} is missing from the generated ServiceNow catalog`);
  return tool;
}

/** The catalog binds the instance host to SERVICENOW_INSTANCE; resolve it as execution does. */
function resolvedEndpoint(toolId: string): ServiceNowEndpoint {
  const endpoint = serviceNowTool(toolId).endpoint;
  assert(endpoint, `${toolId} has no endpoint`);
  return { ...endpoint, url: endpoint.url.replace("{{env.SERVICENOW_INSTANCE}}", INSTANCE) };
}

async function send(toolId: string, args: Record<string, unknown>, reply?: unknown) {
  const requests: Array<{ url: URL; method: string | undefined; body: string | undefined }> = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "servicenow",
    toolId,
    endpoint: resolvedEndpoint(toolId),
    args,
    authHeaders: {},
    allowedOrigin: ORIGIN,
    transport: ({ url, init }) => {
      requests.push({
        url,
        method: init.method,
        body: init.body === undefined ? undefined : String(init.body),
      });
      return Promise.resolve(
        reply === undefined ? new Response(null, { status: 204 }) : Response.json(reply),
      );
    },
  });
  assertEquals(requests.length, 1);
  return { request: requests[0]!, result };
}

async function rejects(toolId: string, args: Record<string, unknown>, expected: string) {
  let sent = false;
  await executeLocalIntegrationEndpoint({
    connectorName: "servicenow",
    toolId,
    endpoint: resolvedEndpoint(toolId),
    args,
    authHeaders: {},
    allowedOrigin: ORIGIN,
    transport: () => {
      sent = true;
      return Promise.resolve(Response.json({}));
    },
  }).then(
    () => assert(false, `${toolId} should refuse ${JSON.stringify(args)}`),
    (error: Error) => assert(error.message.includes(expected), error.message),
  );
  assertEquals(sent, false);
}

describe("ServiceNow API coverage", () => {
  it("pages every list and search tool with sysparm_offset", async () => {
    const paged = [
      "servicenow__list_incidents",
      "servicenow__list_interactions",
      "servicenow__list_requests",
      "servicenow__list_request_items",
      "servicenow__search_knowledge",
      "servicenow__search_users",
      "servicenow__list_table_records",
      "servicenow__list_change_requests",
      "servicenow__list_catalogs",
      "servicenow__list_catalog_categories",
      "servicenow__list_catalog_items",
      "servicenow__list_attachments",
    ];
    const withoutOffset = paged.filter((toolId) =>
      serviceNowTool(toolId).endpoint?.params?.sysparm_offset === undefined
    );
    assertEquals(withoutOffset, []);

    // The offset reaches the provider only when the caller supplies it: an
    // execution default would send sysparm_offset=0 on every first page.
    const first = await send("servicenow__list_incidents", {}, { result: [] });
    assertEquals(first.request.url.searchParams.get("sysparm_offset"), null);

    const second = await send(
      "servicenow__list_incidents",
      { sysparm_limit: 25, sysparm_offset: 25 },
      { result: [] },
    );
    assertEquals(second.request.url.searchParams.get("sysparm_limit"), "25");
    assertEquals(second.request.url.searchParams.get("sysparm_offset"), "25");
  });

  it("reads any table, and keeps the table name to one path segment", async () => {
    const { request } = await send(
      "servicenow__list_table_records",
      {
        tableName: "change_request",
        sysparm_query: "active=true^ORDERBYDESCstart_date",
        sysparm_fields: "sys_id,number,state",
        sysparm_limit: 10,
        sysparm_offset: 10,
      },
      { result: [{ number: "CHG0030001" }] },
    );
    assertEquals(request.method, "GET");
    assertEquals(request.url.pathname, "/api/now/v1/table/change_request");
    assertEquals(
      request.url.searchParams.get("sysparm_query"),
      "active=true^ORDERBYDESCstart_date",
    );
    assertEquals(request.url.searchParams.get("sysparm_offset"), "10");

    // A table name is interpolated into the path, so only [a-z0-9_] is accepted.
    await rejects(
      "servicenow__list_table_records",
      { tableName: "../../oauth_token.do" },
      "pattern",
    );
  });

  it("gets one record from any table", async () => {
    const { request } = await send(
      "servicenow__get_table_record",
      { tableName: "problem", sysId: SYS_ID },
      { result: { sys_id: SYS_ID } },
    );
    assertEquals(request.method, "GET");
    assertEquals(request.url.pathname, `/api/now/v1/table/problem/${SYS_ID}`);
    assertEquals(request.url.searchParams.get("sysparm_display_value"), "all");
  });

  it("sends a created record as the whole request body", async () => {
    assertEquals(serviceNowTool("servicenow__create_table_record").requiresWrite, true);

    const { request } = await send(
      "servicenow__create_table_record",
      {
        tableName: "problem",
        record: { short_description: "Disk full on db-01", assignment_group: "Database" },
      },
      { result: { sys_id: SYS_ID } },
    );
    assertEquals(request.method, "POST");
    assertEquals(request.url.pathname, "/api/now/v1/table/problem");
    assertEquals(JSON.parse(request.body ?? ""), {
      short_description: "Disk full on db-01",
      assignment_group: "Database",
    });
  });

  it("writes an encrypted field only with sysparm_input_display_value", async () => {
    const { request } = await send(
      "servicenow__update_table_record",
      {
        tableName: "incident",
        sysId: SYS_ID,
        sysparm_input_display_value: true,
        record: { state: "2", work_notes: "Waiting on the vendor" },
      },
      { result: { sys_id: SYS_ID } },
    );
    assertEquals(request.method, "PATCH");
    assertEquals(request.url.pathname, `/api/now/v1/table/incident/${SYS_ID}`);
    assertEquals(request.url.searchParams.get("sysparm_input_display_value"), "true");
    assertEquals(JSON.parse(request.body ?? ""), {
      state: "2",
      work_notes: "Waiting on the vendor",
    });
  });

  it("deletes a record and accepts the provider's empty 204", async () => {
    assertEquals(serviceNowTool("servicenow__delete_table_record").requiresWrite, true);

    const { request, result } = await send("servicenow__delete_table_record", {
      tableName: "incident",
      sysId: SYS_ID,
    });
    assertEquals(request.method, "DELETE");
    assertEquals(request.url.pathname, `/api/now/v1/table/incident/${SYS_ID}`);
    assertEquals(request.body, undefined);
    assertEquals(result, null);
  });

  it("counts records through the Aggregate API", async () => {
    const { request, result } = await send(
      "servicenow__get_table_stats",
      {
        tableName: "incident",
        sysparm_query: "priority=1",
        sysparm_group_by: "assignment_group",
      },
      { result: { stats: { count: "7" } } },
    );
    assertEquals(request.url.pathname, "/api/now/v1/stats/incident");
    assertEquals(request.url.searchParams.get("sysparm_count"), "true");
    assertEquals(request.url.searchParams.get("sysparm_group_by"), "assignment_group");
    assert(JSON.stringify(result).includes('"count":"7"'));
  });

  it("reads change requests and their conflicts", async () => {
    const list = await send(
      "servicenow__list_change_requests",
      { sysparm_limit: 10, sysparm_offset: 20 },
      { result: [{ number: { value: "CHG0030001" } }] },
    );
    assertEquals(list.request.url.pathname, "/api/sn_chg_rest/change");
    assertEquals(list.request.url.searchParams.get("sysparm_offset"), "20");

    const get = await send("servicenow__get_change_request", { sysId: SYS_ID }, { result: {} });
    assertEquals(get.request.url.pathname, `/api/sn_chg_rest/change/${SYS_ID}`);

    const conflicts = await send(
      "servicenow__get_change_conflicts",
      { sysId: SYS_ID },
      { result: [] },
    );
    assertEquals(conflicts.request.method, "GET");
    assertEquals(conflicts.request.url.pathname, `/api/sn_chg_rest/change/${SYS_ID}/conflict`);
  });

  it("requests a CI change window and reads the available slots by worker ID", async () => {
    const workerId = "abcd1234abcd1234abcd1234abcd1234";
    const pending = { worker: { sysId: workerId }, state: { value: 1 } };
    const schedule = await send(
      "servicenow__get_ci_change_schedule",
      { ciSysId: SYS_ID, duration_in_seconds: 1800 },
      { result: pending },
    );
    assertEquals(schedule.request.url.pathname, `/api/sn_chg_rest/change/ci/${SYS_ID}/schedule`);
    assertEquals(schedule.request.url.searchParams.get("duration_in_seconds"), "1800");
    assertEquals(schedule.result, pending);

    const complete = {
      state: { value: 3 },
      payload: { spans: [{ start: { value: "2026-12-24 09:00:00" } }] },
    };
    const slots = await send(
      "servicenow__get_change_worker",
      { sysId: workerId },
      { result: complete },
    );
    assertEquals(slots.request.method, "GET");
    assertEquals(slots.request.url.pathname, `/api/sn_chg_rest/change/worker/${workerId}`);
    assertEquals(slots.result, complete);
  });

  it("refuses a CI schedule request without a duration before sending it", async () => {
    await rejects(
      "servicenow__get_ci_change_schedule",
      { ciSysId: SYS_ID },
      'duration_in_seconds" is required',
    );
  });

  it("starts a conflict check and deletes a change request as writes", async () => {
    assertEquals(serviceNowTool("servicenow__check_change_conflicts").requiresWrite, true);
    assertEquals(serviceNowTool("servicenow__delete_change_request").requiresWrite, true);

    const check = await send(
      "servicenow__check_change_conflicts",
      { sysId: SYS_ID },
      { result: { status: "pending" } },
    );
    assertEquals(check.request.method, "POST");
    assertEquals(check.request.url.pathname, `/api/sn_chg_rest/change/${SYS_ID}/conflict`);

    const removed = await send("servicenow__delete_change_request", { sysId: SYS_ID });
    assertEquals(removed.request.method, "DELETE");
    assertEquals(removed.request.url.pathname, `/api/sn_chg_rest/change/${SYS_ID}`);
  });

  it("browses the service catalog before ordering an item", async () => {
    const catalogs = await send("servicenow__list_catalogs", {}, { result: [] });
    assertEquals(catalogs.request.url.pathname, "/api/sn_sc/v1/servicecatalog/catalogs");

    const categories = await send(
      "servicenow__list_catalog_categories",
      { catalogSysId: SYS_ID },
      { result: [] },
    );
    assertEquals(
      categories.request.url.pathname,
      `/api/sn_sc/v1/servicecatalog/catalogs/${SYS_ID}/categories`,
    );

    const category = await send(
      "servicenow__get_catalog_category",
      { categorySysId: SYS_ID },
      { result: {} },
    );
    assertEquals(
      category.request.url.pathname,
      `/api/sn_sc/v1/servicecatalog/categories/${SYS_ID}`,
    );

    const items = await send(
      "servicenow__list_catalog_items",
      { sysparm_text: "laptop", sysparm_offset: 25 },
      { result: [] },
    );
    assertEquals(items.request.url.pathname, "/api/sn_sc/v1/servicecatalog/items");
    assertEquals(items.request.url.searchParams.get("sysparm_text"), "laptop");

    const item = await send("servicenow__get_catalog_item", { itemSysId: SYS_ID }, { result: {} });
    assertEquals(item.request.url.pathname, `/api/sn_sc/v1/servicecatalog/items/${SYS_ID}`);
    // Create Request orders the same sys_id this tool reads.
    assertEquals(
      serviceNowTool("servicenow__create_request").endpoint?.params?.catalogItemSysId?.required,
      true,
    );
  });

  it("lists, downloads, uploads and deletes attachments", async () => {
    const list = await send(
      "servicenow__list_attachments",
      { sysparm_query: `table_name=incident^table_sys_id=${SYS_ID}` },
      { result: [] },
    );
    assertEquals(list.request.url.pathname, "/api/now/v1/attachment");

    const metadata = await send("servicenow__get_attachment", { sysId: SYS_ID }, { result: {} });
    assertEquals(metadata.request.url.pathname, `/api/now/v1/attachment/${SYS_ID}`);

    // Upload sends the decoded bytes as the whole body, which only the hosted
    // executor assembles, so assert the declared contract rather than a local call.
    const upload = serviceNowTool("servicenow__upload_attachment");
    assertEquals(upload.requiresWrite, true);
    assertEquals(upload.endpoint?.method, "POST");
    assertEquals(upload.endpoint?.url.endsWith("/api/now/v1/attachment/file"), true);
    assertEquals(upload.endpoint?.bodyMode, "raw");
    assertEquals(upload.endpoint?.contentType, "application/octet-stream");
    assertEquals(upload.endpoint?.body?.content?.encoding, "base64");
    assertEquals(upload.endpoint?.body?.content?.required, true);
    for (const name of ["table_name", "table_sys_id", "file_name"]) {
      assertEquals(upload.endpoint?.params?.[name]?.required, true, name);
      assertEquals(upload.endpoint?.params?.[name]?.in, "query", name);
    }

    assertEquals(serviceNowTool("servicenow__delete_attachment").requiresWrite, true);
    const removed = await send("servicenow__delete_attachment", { sysId: SYS_ID });
    assertEquals(removed.request.method, "DELETE");
    assertEquals(removed.request.url.pathname, `/api/now/v1/attachment/${SYS_ID}`);
  });

  it("returns attachment content as base64 rather than parsed JSON", async () => {
    const endpoint = resolvedEndpoint("servicenow__download_attachment");
    assertEquals(endpoint.response?.encoding, "base64");
    const result = await executeLocalIntegrationEndpoint({
      connectorName: "servicenow",
      toolId: "servicenow__download_attachment",
      endpoint,
      args: { sysId: SYS_ID },
      authHeaders: {},
      allowedOrigin: ORIGIN,
      transport: () =>
        Promise.resolve(
          new Response("disk full\n", { headers: { "content-type": "text/plain" } }),
        ),
    }) as Record<string, unknown>;
    assertEquals(result.content_base64, "ZGlzayBmdWxsCg==");
    assertEquals(result.content_type, "text/plain");
  });

  it("declares the supported kind for each ServiceNow tool", () => {
    for (const tool of servicenow!.tools) {
      assertEquals(tool.kind, tool.requiresWrite ? "write" : "read", tool.id);
    }
  });

  it("marks every tool that changes the instance as a write", () => {
    const writes = (servicenow?.tools ?? [])
      .filter((tool) => tool.endpoint && tool.endpoint.method !== "GET")
      .map((tool) => tool.id);
    const readOnlyWrites = (servicenow?.tools ?? [])
      .filter((tool) => tool.endpoint?.method !== "GET" && tool.requiresWrite !== true)
      .map((tool) => tool.id);

    assertEquals(readOnlyWrites, []);
    assert(writes.length >= 12, `expected the write set to grow, got ${writes.length}`);
  });
});
