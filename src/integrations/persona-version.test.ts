import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Match the API version of the examples in persona-reads.test.ts.
// https://docs.withpersona.com/2026-09-29/api-reference/inquiry-templates/retrieve-an-inquiry-template
const version = "2026-09-29";
const inquiry = { inquiryId: "inq_ABC123" };
const template = { inquiryTemplateId: "itmpl_ABC123" };
const batchJob = { batchJobId: "mprtpr_XYZ789" };
const tag = { ...inquiry, meta: { "tag-name": "Review" } };
const inputs: Record<string, Record<string, unknown>> = {
  persona__list_inquiries: {},
  persona__get_inquiry: inquiry,
  persona__list_user_audit_logs: {},
  persona__get_user_audit_log: { userAuditLogId: "ual_ABC123" },
  persona__search_webhook_events: {},
  persona__list_inquiry_sessions: inquiry,
  persona__get_inquiry_session: { inquirySessionId: "iqse_ABC123" },
  persona__list_inquiry_templates: {},
  persona__get_inquiry_template: template,
  persona__list_inquiry_template_versions: template,
  persona__list_importers: {},
  persona__get_importer: { importerId: "mprt_ABC123" },
  persona__get_batch_job: batchJob,
  persona__list_batch_job_errors: batchJob,
  persona__list_lists: {},
  persona__get_list: { listId: "lst_ABC123" },
  persona__list_workflow_runs: {},
  persona__get_workflow_run: { workflowRunId: "wfr_XYZ789" },
  persona__list_workflow_versions: { workflowId: "wfl_ABC123" },
  persona__list_transactions: {},
  persona__get_transaction: { transactionId: "txn_ABC123" },
  persona__get_transaction_type: { transactionTypeId: "txntp_ABC123" },
  persona__add_inquiry_tag: tag,
  persona__remove_inquiry_tag: tag,
  persona__set_inquiry_tags: { ...inquiry, meta: { "tag-name": ["Review", "Priority"] } },
  persona__approve_inquiry: inquiry,
  persona__decline_inquiry: inquiry,
  persona__create_graph_query: {
    data: {
      attributes: {
        "graph-query-template-id": "grphqt_ABC123",
        "parameter-map": { "account-id": "act_ABC123" },
      },
    },
  },
  persona__get_graph_query: { graphQueryId: "grphq_ABC123" },
};

describe("Persona API version", () => {
  const persona = connectors.find((connector) => connector.name === "persona");
  assert(persona);

  it("covers every Persona tool", () => {
    assertEquals(persona.tools.map((tool) => tool.id).sort(), Object.keys(inputs).sort());
  });

  for (const [id, args] of Object.entries(inputs)) {
    it(`pins Persona-Version outside the inputs of ${id}`, async () => {
      const tool = persona.tools.find((candidate) => candidate.id === id);
      assert(tool?.endpoint);
      for (const supplied of [args, { ...args, "Persona-Version": "2023-01-05" }]) {
        let sentVersion: string | null = null;
        await executeLocalIntegrationEndpoint({
          connectorName: "persona",
          toolId: id,
          endpoint: tool.endpoint,
          args: supplied,
          authHeaders: {},
          allowedOrigin: "https://api.withpersona.com",
          transport: ({ init }) => {
            sentVersion = new Headers(init.headers).get("Persona-Version");
            return Promise.resolve(Response.json({ data: [] }));
          },
        });
        assertEquals(sentVersion, version);
      }
      const { parameters } = toolDefinition({ ...tool, id }, tool.endpoint, []);
      assert(!Object.hasOwn(parameters.properties ?? {}, "Persona-Version"));
      // The hosted executor enforces parameter patterns on direct calls.
      assertEquals(tool.endpoint.params?.["Persona-Version"]?.pattern, `^${version}$`);
    });
  }
});
