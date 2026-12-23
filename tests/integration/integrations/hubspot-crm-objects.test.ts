import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { getConnector } from "../../../src/integrations/index.ts";
import { toolDefinition } from "../../../src/integrations/local-tool-source.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

const ORIGIN = "https://api.hubapi.com";

function hubspotTool(toolId: string) {
  const tool = getConnector("hubspot")?.tools.find((candidate) => candidate.id === toolId);
  assert(tool, `${toolId} is missing from the generated HubSpot catalog`);
  assert(tool.endpoint, `${toolId} has no endpoint spec`);
  return { ...tool, endpoint: tool.endpoint };
}

interface SentRequest {
  method: string;
  url: URL;
  body: unknown;
}

async function call(
  toolId: string,
  args: Record<string, unknown>,
  responseBody: unknown = { id: "1" },
): Promise<{ sent: SentRequest; result: unknown }> {
  const requests: SentRequest[] = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "hubspot",
    toolId,
    endpoint: hubspotTool(toolId).endpoint,
    args,
    authHeaders: {},
    allowedOrigin: ORIGIN,
    transport: ({ url, init }) => {
      requests.push({
        method: String(init.method),
        url,
        body: init.body === undefined || init.body === null
          ? undefined
          : JSON.parse(String(init.body)),
      });
      return Promise.resolve(Response.json(responseBody));
    },
  });
  assertEquals(requests.length, 1);
  return { sent: requests[0]!, result };
}

// The four record types veryfront-issue-inbox#5553 rates high and that had no tool.
const RECORD_TYPES = [
  { singular: "deal", plural: "deals", idParam: "dealId", search: true },
  { singular: "ticket", plural: "tickets", idParam: "ticketId", search: true },
  { singular: "note", plural: "notes", idParam: "noteId", search: false },
  { singular: "task", plural: "tasks", idParam: "taskId", search: false },
] as const;

describe("HubSpot deal, ticket, note and task tools", () => {
  for (const { singular, plural, idParam, search } of RECORD_TYPES) {
    const base = `/crm/v3/objects/${plural}`;

    it(`reads one ${singular} without write authority`, async () => {
      const toolId = `hubspot__get_${singular}`;
      assertEquals(hubspotTool(toolId).requiresWrite, false);
      const { sent } = await call(toolId, {
        [idParam]: "4711",
        properties: "hs_object_id,hs_lastmodifieddate",
        associations: "contacts,companies",
      });
      assertEquals(sent.method, "GET");
      assertEquals(sent.url.pathname, `${base}/4711`);
      assertEquals(sent.url.searchParams.get("properties"), "hs_object_id,hs_lastmodifieddate");
      assertEquals(sent.url.searchParams.get("associations"), "contacts,companies");
    });

    it(`creates a ${singular} as a write, with its associations`, async () => {
      const toolId = `hubspot__create_${singular}`;
      const tool = hubspotTool(toolId);
      assertEquals(tool.requiresWrite, true);
      assertEquals(tool.endpoint.body?.properties?.required, true);
      const associations = [{
        to: { id: "101" },
        types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: 1 }],
      }];
      const { sent } = await call(toolId, { properties: { example: "value" }, associations });
      assertEquals(sent.method, "POST");
      assertEquals(sent.url.pathname, base);
      assertEquals(sent.body, { properties: { example: "value" }, associations });
    });

    it(`updates a ${singular} as a write`, async () => {
      const toolId = `hubspot__update_${singular}`;
      assertEquals(hubspotTool(toolId).requiresWrite, true);
      const { sent } = await call(toolId, { [idParam]: "4711", properties: { example: "new" } });
      assertEquals(sent.method, "PATCH");
      assertEquals(sent.url.pathname, `${base}/4711`);
      assertEquals(sent.body, { properties: { example: "new" } });
    });

    it(`refuses to update a ${singular} without properties`, async () => {
      await assertRejects(() => call(`hubspot__update_${singular}`, { [idParam]: "4711" }));
    });

    if (search) {
      it(`searches ${plural} and keeps the next-page cursor`, async () => {
        const toolId = `hubspot__search_${plural}`;
        assertEquals(hubspotTool(toolId).requiresWrite, false);
        const page = {
          total: 3,
          results: [{ id: "1" }, { id: "2" }],
          paging: { next: { after: "2" } },
        };
        const { sent, result } = await call(toolId, { query: "renewal", limit: 2 }, page);
        assertEquals(sent.method, "POST");
        assertEquals(sent.url.pathname, `${base}/search`);
        assertEquals(sent.body, { query: "renewal", limit: 2 });
        assertEquals(result, page);
      });
    }
  }
});

describe("HubSpot search by object type", () => {
  const TOOL_ID = "hubspot__search_objects";

  it("is a read tool that searches the named object type", async () => {
    assertEquals(hubspotTool(TOOL_ID).requiresWrite, false);
    const filterGroups = [{
      filters: [{ propertyName: "hs_task_status", operator: "EQ", value: "NOT_STARTED" }],
    }];
    const page = { total: 1, results: [{ id: "9" }], paging: { next: { after: "1" } } };
    const { sent, result } = await call(TOOL_ID, { objectType: "tasks", filterGroups }, page);
    assertEquals(sent.method, "POST");
    assertEquals(sent.url.pathname, "/crm/v3/objects/tasks/search");
    assertEquals(sent.body, { filterGroups, limit: 10 });
    assertEquals(result, page);
  });

  it("accepts object type IDs and custom object names", async () => {
    for (const objectType of ["0-3", "2-1234567", "p1234_service_plans"]) {
      const { sent } = await call(TOOL_ID, { objectType, limit: 1 }, { total: 0, results: [] });
      assertEquals(sent.url.pathname, `/crm/v3/objects/${objectType}/search`);
    }
  });

  it("refuses an object type that would change the request path", async () => {
    for (const objectType of ["deals/batch/archive", "../owners", "deals?x=1", ""]) {
      await assertRejects(() => call(TOOL_ID, { objectType }));
    }
  });
});

describe("HubSpot pipeline tools", () => {
  it("lists the pipelines of an object type", async () => {
    const toolId = "hubspot__list_pipelines";
    assertEquals(hubspotTool(toolId).requiresWrite, false);
    const pipelines = [{ id: "default", label: "Sales pipeline", stages: [] }];
    const { sent, result } = await call(toolId, { objectType: "deals" }, { results: pipelines });
    assertEquals(sent.method, "GET");
    assertEquals(sent.url.pathname, "/crm/v3/pipelines/deals");
    assertEquals(result, pipelines);
  });

  it("reads one pipeline", async () => {
    const toolId = "hubspot__get_pipeline";
    assertEquals(hubspotTool(toolId).requiresWrite, false);
    const { sent } = await call(toolId, { objectType: "tickets", pipelineId: "0" });
    assertEquals(sent.method, "GET");
    assertEquals(sent.url.pathname, "/crm/v3/pipelines/tickets/0");
  });

  it("lists the stages of a pipeline", async () => {
    const toolId = "hubspot__list_pipeline_stages";
    assertEquals(hubspotTool(toolId).requiresWrite, false);
    const stages = [{ id: "appointmentscheduled", label: "Appointment scheduled" }];
    const { sent, result } = await call(
      toolId,
      { objectType: "deals", pipelineId: "default" },
      { results: stages },
    );
    assertEquals(sent.method, "GET");
    assertEquals(sent.url.pathname, "/crm/v3/pipelines/deals/default/stages");
    assertEquals(result, stages);
  });

  it("refuses an object type that would change the request path", async () => {
    await assertRejects(() => call("hubspot__list_pipelines", { objectType: "deals/default" }));
  });
});

describe("HubSpot model input schemas", () => {
  it("defines items for every array input, including nested filters and associations", () => {
    function checkArrays(schema: unknown, path: string): void {
      if (!schema || typeof schema !== "object") return;
      const node = schema as Record<string, unknown>;
      if (node.type === "array") assert(node.items, `${path} needs items`);
      for (const [key, value] of Object.entries(node)) {
        checkArrays(value, `${path}.${key}`);
      }
    }
    for (const tool of getConnector("hubspot")!.tools) {
      if (!tool.endpoint) continue;
      checkArrays(toolDefinition(tool, tool.endpoint, []).parameters, tool.id);
    }
  });
});
