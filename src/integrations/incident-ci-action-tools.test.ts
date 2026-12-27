import "#veryfront/schemas/_test-setup.ts";
import { VeryfrontError } from "#veryfront/errors";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { toolDefinition } from "./local-tool-source.ts";
import { maskOldToolOutputs } from "../chat/message-prep.ts";
import { connectors } from "./_data.ts";
import {
  executeLocalIntegrationEndpoint,
  type LocalIntegrationEndpointTransportRequest,
} from "./local-endpoint-executor.ts";
import type { IntegrationToolMeta } from "./schema.ts";

type IntegrationEndpoint = NonNullable<IntegrationToolMeta["endpoint"]>;

function getTool(connectorName: string, toolId: string): IntegrationToolMeta {
  const tool = connectors.find((connector) => connector.name === connectorName)?.tools.find(
    (item) => item.id === `${connectorName}__${toolId}`,
  );
  assert(tool, `Expected ${connectorName}__${toolId} to exist`);
  return tool;
}

function getEndpoint(connectorName: string, toolId: string): IntegrationEndpoint {
  const endpoint = getTool(connectorName, toolId).endpoint;
  assert(endpoint, `Expected ${connectorName}__${toolId} to have an endpoint`);
  return endpoint;
}

interface Capture {
  request: LocalIntegrationEndpointTransportRequest;
  result: unknown;
}

/** Runs one catalog tool against a mocked provider response and returns the request it sent. */
async function call(
  connectorName: string,
  toolId: string,
  args: Record<string, unknown>,
  response: () => Response,
  endpointOverride?: Partial<IntegrationEndpoint>,
): Promise<Capture> {
  const endpoint = { ...getEndpoint(connectorName, toolId), ...endpointOverride };
  const requests: LocalIntegrationEndpointTransportRequest[] = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName,
    toolId: `${connectorName}__${toolId}`,
    endpoint,
    args,
    authHeaders: { Authorization: "Bearer synthetic" },
    allowedOrigin: new URL(endpoint.url).origin,
    transport: (request) => {
      requests.push(request);
      return Promise.resolve(response());
    },
  });
  assertEquals(requests.length, 1);
  return { request: requests[0]!, result };
}

function body(request: LocalIntegrationEndpointTransportRequest): unknown {
  return JSON.parse(String(request.init.body));
}

function header(request: LocalIntegrationEndpointTransportRequest, name: string): string | null {
  return new Headers(request.init.headers).get(name);
}

describe("incident and CI action tools write authority", () => {
  it("serves every action tool as a write and every incident read as a read", () => {
    const expected: Array<[string, string, boolean]> = [
      ["pagerduty", "add_incident_note", true],
      ["pagerduty", "acknowledge_incident", true],
      ["betterstack", "acknowledge_incident", true],
      ["betterstack", "resolve_incident", true],
      ["datadog", "list_incidents", false],
      ["datadog", "get_incident", false],
      ["datadog", "create_incident", true],
      ["circleci", "rerun_workflow", true],
      ["circleci", "approve_job", true],
    ];

    for (const [connectorName, toolId, requiresWrite] of expected) {
      assertEquals(
        getTool(connectorName, toolId).requiresWrite,
        requiresWrite,
        `${connectorName}__${toolId} requiresWrite`,
      );
    }
  });
});

describe("PagerDuty incident action requests", () => {
  it("adds a note to an incident with the From header PagerDuty requires", async () => {
    const note = {
      id: "PWL7QXS",
      user: { id: "PXPGF42", type: "user_reference", summary: "Demo Responder" },
      content: "Restarted the worker pool",
      created_at: "2026-12-20T10:15:00Z",
    };
    const { request, result } = await call(
      "pagerduty",
      "add_incident_note",
      {
        incidentId: "PT4KHLK",
        from: "responder@example.com",
        note: { content: "Restarted the worker pool" },
      },
      () => Response.json({ note }, { status: 201 }),
    );

    assertEquals(request.init.method, "POST");
    assertEquals(request.url.href, "https://api.pagerduty.com/incidents/PT4KHLK/notes");
    assertEquals(header(request, "From"), "responder@example.com");
    assertEquals(body(request), { note: { content: "Restarted the worker pool" } });
    assertEquals(result, { note });
  });

  it("acknowledges an incident and cannot be widened into a resolve or reassign", async () => {
    const incident = { id: "PT4KHLK", type: "incident", status: "acknowledged" };
    const { request, result } = await call(
      "pagerduty",
      "acknowledge_incident",
      {
        incidentId: "PT4KHLK",
        from: "responder@example.com",
        incident: { type: "incident_reference", status: "resolved" },
      },
      () => Response.json({ incident }),
    );

    assertEquals(request.init.method, "PUT");
    assertEquals(request.url.href, "https://api.pagerduty.com/incidents/PT4KHLK");
    assertEquals(header(request, "From"), "responder@example.com");
    assertEquals(body(request), {
      incident: { type: "incident_reference", status: "acknowledged" },
    });
    assertEquals(result, { incident });
  });
});

describe("Better Stack incident action requests", () => {
  const incident = (attributes: Record<string, unknown>) => ({
    data: { id: "8231", type: "incident", attributes: { name: "api.example.com", ...attributes } },
  });

  it("acknowledges an incident and records who acknowledged it", async () => {
    const acknowledged = incident({
      acknowledged_at: "2026-12-20T10:15:00.000Z",
      acknowledged_by: "responder@example.com",
      resolved_at: null,
    });
    const { request, result } = await call(
      "betterstack",
      "acknowledge_incident",
      { incidentId: "8231", acknowledged_by: "responder@example.com" },
      () => Response.json(acknowledged),
    );

    assertEquals(request.init.method, "POST");
    assertEquals(
      request.url.href,
      "https://uptime.betterstack.com/api/v8/incidents/8231/acknowledge",
    );
    assertEquals(body(request), { acknowledged_by: "responder@example.com" });
    assertEquals(result, acknowledged);
  });

  it("resolves an incident and records who resolved it", async () => {
    const resolved = incident({
      resolved_at: "2026-12-20T10:42:00.000Z",
      resolved_by: "responder@example.com",
    });
    const { request, result } = await call(
      "betterstack",
      "resolve_incident",
      { incidentId: "8231", resolved_by: "responder@example.com" },
      () => Response.json(resolved),
    );

    assertEquals(request.init.method, "POST");
    assertEquals(request.url.href, "https://uptime.betterstack.com/api/v8/incidents/8231/resolve");
    assertEquals(body(request), { resolved_by: "responder@example.com" });
    assertEquals(result, resolved);
  });
});

describe("Datadog incident requests", () => {
  const datadogIncident = {
    id: "00000000-0000-0000-1234-000000000000",
    type: "incidents",
    attributes: {
      public_id: 42,
      title: "Checkout latency above SLO",
      state: "active",
      severity: "SEV-2",
      customer_impacted: true,
    },
  };

  function siteUrl(toolId: string): Partial<IntegrationEndpoint> {
    const template = getEndpoint("datadog", toolId).url;
    assert(
      template.startsWith("https://api.{{env.DD_SITE}}/api/v2/incidents"),
      `datadog__${toolId} must call the incidents API on the configured Datadog site`,
    );
    return { url: template.replace("{{env.DD_SITE}}", "datadoghq.eu") };
  }

  it("lists incidents with Datadog's bracketed page parameters", async () => {
    const page = {
      data: [datadogIncident],
      meta: { pagination: { offset: 20, next_offset: 30, size: 10 } },
    };
    const { request, result } = await call(
      "datadog",
      "list_incidents",
      { page_size: 10, page_offset: 20 },
      () => Response.json(page),
      siteUrl("list_incidents"),
    );

    assertEquals(request.init.method, "GET");
    assertEquals(
      request.url.origin + request.url.pathname,
      "https://api.datadoghq.eu/api/v2/incidents",
    );
    assertEquals(request.url.searchParams.get("page[size]"), "10");
    assertEquals(request.url.searchParams.get("page[offset]"), "20");
    assertEquals(request.init.body ?? null, null);
    assertEquals(result, page);
  });

  it("gets one incident by ID", async () => {
    const { request, result } = await call(
      "datadog",
      "get_incident",
      { incidentId: datadogIncident.id },
      () => Response.json({ data: datadogIncident }),
      siteUrl("get_incident"),
    );

    assertEquals(request.init.method, "GET");
    assertEquals(
      request.url.href,
      `https://api.datadoghq.eu/api/v2/incidents/${datadogIncident.id}`,
    );
    assertEquals(result, { data: datadogIncident });
  });

  it("creates an incident from the JSON:API payload Datadog expects", async () => {
    const data = {
      type: "incidents",
      attributes: {
        title: "Checkout latency above SLO",
        customer_impacted: true,
        customer_impact_scope: "Checkout customers",
      },
    };
    const { request, result } = await call(
      "datadog",
      "create_incident",
      { data },
      () => Response.json({ data: datadogIncident }, { status: 201 }),
      siteUrl("create_incident"),
    );

    assertEquals(request.init.method, "POST");
    assertEquals(request.url.href, "https://api.datadoghq.eu/api/v2/incidents");
    assertEquals(body(request), { data });
    assertEquals(result, { data: datadogIncident });
  });
});

describe("CircleCI workflow action requests", () => {
  const workflowId = "5034460f-c7c4-4c43-9457-de07e2029e7b";

  it("reruns a workflow from its failed jobs", async () => {
    const accepted = { workflow_id: "0e53027b-521a-4c40-9042-47e72b3c63a3" };
    const { request, result } = await call(
      "circleci",
      "rerun_workflow",
      { workflowId, from_failed: true },
      () => Response.json(accepted, { status: 202 }),
    );

    assertEquals(request.init.method, "POST");
    assertEquals(request.url.href, `https://circleci.com/api/v2/workflow/${workflowId}/rerun`);
    assertEquals(body(request), { from_failed: true });
    assertEquals(result, accepted);
  });

  it("reruns selected jobs", async () => {
    const jobs = ["c65b68ef-e73b-4bf2-be9a-7a322a9df150"];
    const { request } = await call(
      "circleci",
      "rerun_workflow",
      { workflowId, jobs },
      () => Response.json({ workflow_id: workflowId }, { status: 202 }),
    );
    assertEquals(body(request), { jobs });
  });

  it("rejects non-string job IDs before sending a request", async () => {
    let calls = 0;
    await assertRejects(
      () =>
        call("circleci", "rerun_workflow", { workflowId, jobs: [123] }, () => {
          calls++;
          return Response.json({});
        }),
      VeryfrontError,
    );
    assertEquals(calls, 0);
  });

  it("does not let a rerun open SSH access to the job", async () => {
    let providerCalls = 0;
    const error = await assertRejects(
      () =>
        call(
          "circleci",
          "rerun_workflow",
          { workflowId, jobs: ["c65b68ef-e73b-4bf2-be9a-7a322a9df150"], enable_ssh: true },
          () => {
            providerCalls += 1;
            return Response.json({});
          },
        ),
      VeryfrontError,
    );

    assert(error instanceof VeryfrontError);
    assertEquals(error.slug, "local-integration-request-invalid");
    assertEquals(providerCalls, 0);
  });

  it("approves an on-hold job by its approval request ID", async () => {
    const approvalRequestId = "47e2b7e4-4b4f-4c1b-9d3a-6c2f0d1f8a11";
    const { request, result } = await call(
      "circleci",
      "approve_job",
      { workflowId, approvalRequestId },
      () => Response.json({ message: "Accepted." }, { status: 202 }),
    );

    assertEquals(request.init.method, "POST");
    assertEquals(
      request.url.href,
      `https://circleci.com/api/v2/workflow/${workflowId}/approve/${approvalRequestId}`,
    );
    assertEquals(request.init.body ?? null, null);
    assertEquals(result, { message: "Accepted." });
  });
});

Deno.test("CircleCI rerun job IDs expose string items to the model", () => {
  const tool = getTool("circleci", "rerun_workflow");
  assert(tool.id);
  const definition = toolDefinition({ ...tool, id: tool.id }, tool.endpoint!, []);
  const properties = (definition.parameters as { properties: Record<string, unknown> }).properties;
  assertEquals(properties.jobs, {
    type: "array",
    items: { type: "string" },
    description: tool.endpoint!.body!.jobs!.description,
  });
});

Deno.test("Datadog incident history keeps the next page offset", () => {
  const masked = maskOldToolOutputs([
    { role: "user", content: "list incidents" },
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "incidents",
        toolName: "datadog__list_incidents",
        input: {},
      }],
    },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "incidents",
        toolName: "datadog__list_incidents",
        output: {
          type: "json",
          value: {
            data: [{
              id: "incident-1",
              attributes: { title: "Latency", detail: "details ".repeat(1000) },
            }],
            meta: { pagination: { offset: 20, next_offset: 30, size: 10 } },
          },
        },
      }],
    },
    { role: "user", content: "next page" },
  ]);
  const message = masked[2];
  assert(message?.role === "tool");
  const output = message.content[0]?.output;
  assert(output?.type === "text");
  assertEquals(JSON.parse(output.value).pagination.next_offset, 30);
});
