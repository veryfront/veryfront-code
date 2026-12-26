import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Trimmed Persona examples, split into pages to exercise the returned cursor.
// https://docs.withpersona.com/2026-09-29/api-reference/user-audit-logs/list-all-user-audit-logs
const auditLog = {
  type: "user-audit-log",
  id: "ual_ABC123",
  attributes: { path: "/api/v1/inquiries", method: "GET", "response-status": 200 },
  relationships: { user: { data: { type: "user", id: "user_ABC123" } } },
};

async function read(
  id: string,
  args: Record<string, unknown>,
  path: string,
  payload: unknown,
  method: "GET" | "POST" = "GET",
) {
  const persona = connectors.find((connector) => connector.name === "persona");
  const tool = persona?.tools.find((candidate) => candidate.id === id);
  assert(tool?.endpoint, `Missing Persona endpoint for ${id}`);
  assertEquals(tool.kind, "read");
  assertEquals(tool.requiresWrite, false);
  assertEquals(toolDefinition({ ...tool, id }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "persona",
    toolId: id,
    endpoint: tool.endpoint,
    requiresWrite: tool.requiresWrite,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.withpersona.com",
    transport: ({ url, init }) => {
      assertEquals(url.href, `https://api.withpersona.com/api/v1/${path}`);
      assertEquals(init.method, method);
      if (method === "POST") {
        assertEquals(new Headers(init.headers).get("content-type"), "application/json");
        assertEquals(JSON.parse(String(init.body)), args);
      } else {
        assertEquals(init.body, undefined);
      }
      return Promise.resolve(Response.json(payload));
    },
  });
  assertEquals(result, payload);
}

describe("Persona user audit logs and webhook events", () => {
  it("lists audit logs and accepts the cursor from links.next", async () => {
    const id = "persona__list_user_audit_logs";
    const path = "user-audit-logs?page%5Bsize%5D=1";
    const next = `/api/v1/${path}&page%5Bafter%5D=ual_ABC123`;
    await read(id, { pageSize: 1 }, path, {
      data: [auditLog],
      links: { prev: null, next },
    });
    const pageAfter = new URL(next, "https://api.withpersona.com").searchParams.get("page[after]");
    await read(id, { pageSize: 1, pageAfter }, `${path}&page%5Bafter%5D=ual_ABC123`, {
      data: [{ ...auditLog, id: "ual_ABC123XYZ" }],
      links: { prev: "/api/v1/user-audit-logs?page%5Bbefore%5D=ual_ABC123XYZ", next: null },
    });
  });

  // https://docs.withpersona.com/2026-09-29/api-reference/user-audit-logs/retrieve-a-user-audit-log
  it("retrieves a single audit log with its user relationship", async () => {
    await read(
      "persona__get_user_audit_log",
      { userAuditLogId: "ual_ABC123" },
      "user-audit-logs/ual_ABC123",
      { data: auditLog },
    );
  });

  it("requires a user audit log ID for lookup", async () => {
    const id = "persona__get_user_audit_log";
    await assertRejects(() => read(id, {}, "", {}), Error, '"userAuditLogId" is required');
    await assertRejects(
      () => read(id, { userAuditLogId: "inq_ABC123" }, "", {}),
      Error,
      '"userAuditLogId" does not match',
    );
  });

  // https://docs.withpersona.com/2026-09-29/api-reference/webhook-events/search-webhook-events
  it("searches failed webhook deliveries with a JSON filter and preserves the next link", async () => {
    await read(
      "persona__search_webhook_events",
      {
        query: { attribute: "status", operator: "eq", value: "failed" },
        sort: { attribute: "updated_at", direction: "desc" },
        page: { size: 10 },
      },
      "webhook-events/search",
      {
        data: [{
          type: "webhook-event",
          id: "wbhe_ABC123",
          attributes: {
            status: "failed",
            "event-name": "inquiry.completed",
            "result-code": 503,
            "attempts-made": 8,
          },
        }],
        links: {
          prev: null,
          next: "/api/v1/webhook-events/search?page%5Bafter%5D=eyJ2IjoxfQ%3D%3D&page%5Bsize%5D=10",
        },
      },
      "POST",
    );
  });
});
