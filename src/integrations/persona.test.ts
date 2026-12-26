import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

// Trimmed Persona list, detail and version responses. The extra pages exercise cursor reuse.
// https://docs.withpersona.com/api-reference/inquiry-templates/list-all-inquiry-templates
// https://docs.withpersona.com/api-reference/inquiry-templates/retrieve-an-inquiry-template
// https://docs.withpersona.com/api-reference/inquiry-templates/list-all-inquiry-template-versions
const template = {
  type: "inquiry-template",
  id: "itmpl_ABC123",
  attributes: { name: "Basic KYC verification flow", status: "active" },
  relationships: {
    "latest-published-version": { data: { type: "inquiry-template-version", id: "itmplv_XYZ789" } },
  },
};

async function read(
  id: string,
  args: Record<string, unknown>,
  expectedPath: string,
  payload: unknown,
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
    args,
    authHeaders: {},
    allowedOrigin: "https://api.withpersona.com",
    transport: ({ url, init }) => {
      assertEquals(init.method, "GET");
      assertEquals(url.href, `https://api.withpersona.com/api/v1/${expectedPath}`);
      return Promise.resolve(Response.json(payload));
    },
  });
  assertEquals(result, payload);
}

describe("Persona inquiry templates", () => {
  it("lists templates and accepts the cursor from links.next", async () => {
    const next = "/api/v1/inquiry-templates?page%5Bafter%5D=itmpl_ABC123";
    await read("persona__list_inquiry_templates", {}, "inquiry-templates", {
      data: [template],
      links: { prev: null, next },
    });
    await read(
      "persona__list_inquiry_templates",
      {
        pageAfter: "itmpl_ABC123",
        pageSize: 1,
      },
      "inquiry-templates?page%5Bsize%5D=1&page%5Bafter%5D=itmpl_ABC123",
      {
        data: [],
        links: { prev: null, next: null },
      },
    );
  });

  it("requests the preceding page using the template cursor", async () => {
    await read(
      "persona__list_inquiry_templates",
      { pageBefore: "itmpl_ABC123" },
      "inquiry-templates?page%5Bbefore%5D=itmpl_ABC123",
      { data: [], links: { prev: null, next: null } },
    );
  });

  it("retrieves a template with its fields and latest published version", async () => {
    await read(
      "persona__get_inquiry_template",
      { inquiryTemplateId: "itmpl_ABC123" },
      "inquiry-templates/itmpl_ABC123",
      {
        data: {
          ...template,
          attributes: {
            ...template.attributes,
            "field-schemas": [{ type: "string", key: "name_first", label: "First Name" }],
          },
        },
      },
    );
  });

  it("keeps the template filter on subsequent version pages", async () => {
    const id = "persona__list_inquiry_template_versions";
    const filter = { inquiryTemplateId: "itmpl_ABC123" };
    const path = "inquiry-template-versions?filter%5Binquiry-template-id%5D=itmpl_ABC123";
    const version = {
      type: "inquiry-template-version",
      id: "itmplv_DRAFT123",
      attributes: { status: "draft", live: false, "published-at": null },
      relationships: {
        "inquiry-template": { data: { type: "inquiry-template", id: "itmpl_ABC123" } },
      },
    };
    await read(id, filter, path, {
      data: [version],
      included: [template],
      links: { prev: null, next: `/api/v1/${path}&page%5Bafter%5D=itmplv_DRAFT123` },
    });
    await read(
      id,
      { ...filter, pageAfter: "itmplv_DRAFT123" },
      `${path}&page%5Bafter%5D=itmplv_DRAFT123`,
      {
        data: [],
        links: { prev: null, next: null },
      },
    );
  });

  it("requires a template ID for the detail and version requests", async () => {
    for (const id of ["persona__get_inquiry_template", "persona__list_inquiry_template_versions"]) {
      await assertRejects(() => read(id, {}, "", {}), Error, '"inquiryTemplateId" is required');
      await assertRejects(
        () => read(id, { inquiryTemplateId: "itmplv_DRAFT123" }, "", {}),
        Error,
        '"inquiryTemplateId" does not match',
      );
    }
  });
});

describe("Persona lists", () => {
  // Persona's response examples with synthetic IDs and names.
  // https://docs.withpersona.com/api-reference/lists/list-all-lists
  // https://docs.withpersona.com/api-reference/lists/retrieve-a-list
  const list = {
    type: "list/phone-number",
    id: "lst_ABC123",
    attributes: {
      name: "Blocked numbers",
      status: "active",
      "archived-at": null,
      "created-at": "2023-08-30T21:31:06.000Z",
      "updated-at": "2023-08-30T21:31:06.000Z",
    },
    relationships: { "list-items": { data: [] } },
  };

  it("lists without filters and preserves the links for paging", async () => {
    const next = "/api/v1/lists?page%5Bafter%5D=lst_XYZ789";
    await read("persona__list_lists", {}, "lists", {
      data: [list],
      links: { prev: null, next },
    });
    await read(
      "persona__list_lists",
      { pageSize: 1, pageAfter: "lst_XYZ789" },
      "lists?page%5Bsize%5D=1&page%5Bafter%5D=lst_XYZ789",
      { data: [], links: { prev: "/api/v1/lists?page%5Bbefore%5D=lst_XYZ789", next: null } },
    );
  });

  it("filters by status when paging backwards", async () => {
    await read(
      "persona__list_lists",
      { status: "active", pageBefore: "lst_XYZ789" },
      "lists?filter%5Bstatus%5D=active&page%5Bbefore%5D=lst_XYZ789",
      { data: [list], links: { prev: null, next: null } },
    );
  });

  it("finds archived lists and retrieves their details by ID", async () => {
    const archived = {
      ...list,
      attributes: {
        ...list.attributes,
        status: "archived",
        "archived-at": "2023-09-01T00:00:00.000Z",
        "updated-at": "2023-09-01T00:00:00.000Z",
      },
    };
    await read(
      "persona__list_lists",
      { status: "archived" },
      "lists?filter%5Bstatus%5D=archived",
      { data: [archived], links: { prev: null, next: null } },
    );
    await read("persona__get_list", { listId: archived.id }, "lists/lst_ABC123", {
      data: archived,
    });
  });

  it("rejects missing or malformed list IDs and unknown statuses before sending a request", async () => {
    await assertRejects(() => read("persona__get_list", {}, "", {}), Error, '"listId" is required');
    for (const listId of ["inq_ABC123", "lst_ABC123/items", "lst_ABC123?include=list-items"]) {
      await assertRejects(
        () => read("persona__get_list", { listId }, "", {}),
        Error,
        '"listId" does not match',
      );
    }
    await assertRejects(
      () => read("persona__list_lists", { status: "deleted" }, "", {}),
      Error,
      '"status" does not match',
    );
  });
});
