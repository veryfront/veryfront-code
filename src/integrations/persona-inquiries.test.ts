import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";

// https://docs.withpersona.com/api-reference/inquiries/list-all-inquiries
const listId = "persona__list_inquiries";
const getId = "persona__get_inquiry";
const base = "https://api.withpersona.com/api/v1/inquiries";
const last = { data: [{ id: "inq_second" }], links: { prev: null, next: null } };

async function request(toolId: string, args: Record<string, unknown>, page: unknown) {
  const tool = connectors.find((connector) => connector.name === "persona")
    ?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint);
  assertEquals(tool.requiresWrite, false);
  const requests: string[] = [];
  const result = await executeLocalIntegrationEndpoint({
    connectorName: "persona",
    toolId,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://api.withpersona.com",
    transport: ({ url, init }) => {
      assertEquals(init.method, "GET");
      requests.push(url.href);
      return Promise.resolve(Response.json(page));
    },
  });
  assertEquals(requests.length, 1);
  return { url: requests[0]!, result };
}

function list(args: Record<string, unknown>, page: unknown = last) {
  return request(listId, args, page);
}

describe(getId, () => {
  it("only sends fields[inquiry] when fields are requested", async () => {
    const args = { inquiryId: "inq_example" };
    const response = { data: { id: args.inquiryId } };
    assertEquals((await request(getId, args, response)).url, base + "/inq_example");
    const { url } = await request(getId, { ...args, fields: "status,created-at" }, response);
    assertEquals(url, base + "/inq_example?fields%5Binquiry%5D=status%2Ccreated-at");
  });
});

describe(listId, () => {
  it("preserves the default and the original limit and status request", async () => {
    assertEquals((await list({})).url, base + "?page%5Blimit%5D=25");
    const page = await list({ "page[limit]": 10, "filter[status]": "pending" });
    assertEquals(page.url, base + "?page%5Blimit%5D=10&filter%5Bstatus%5D=pending");
  });

  it("returns the next cursor beside the native page and accepts it with the same filters", async () => {
    const first = {
      data: [{ id: "inq_first" }],
      links: { next: "/api/v1/inquiries?page%5Bafter%5D=inq_%66irst&filter%5Bstatus%5D=pending" },
    };
    const filters = { "page[limit]": 1, "filter[status]": "pending", referenceId: "ref+1" };
    const { result } = await list(filters, first);
    assertEquals(result, { ...first, nextCursor: "inq_first" });
    assert(result && typeof result === "object" && "nextCursor" in result);
    const second = await list({ ...filters, pageAfter: result.nextCursor });
    assertEquals(second.result, last);
    assertEquals(Object.fromEntries(new URL(second.url).searchParams), {
      "page[limit]": "1",
      "filter[status]": "pending",
      "filter[reference-id]": "ref+1",
      "page[after]": "inq_first",
    });
  });

  for (
    const [input, key, value] of [
      ["pageBefore", "page[before]", "inq_second"],
      ["fields", "fields[inquiry]", "status,created-at"],
      ["referenceId", "filter[reference-id]", "ref & +/="],
      ["accountId", "filter[account-id]", "act_example"],
      ["createdAtStart", "filter[created-at-start]", "2026-01-01T10:00:00+02:00"],
      ["createdAtEnd", "filter[created-at-end]", "2026-02-01T10:00:00Z"],
    ] as const
  ) {
    it(`sends ${input} as ${key}`, async () => {
      const { url } = await list({ [input]: value });
      assertEquals(url, base + "?" + new URLSearchParams({ "page[limit]": "25", [key]: value }));
    });
  }

  it("accepts absolute next links without overwriting existing fields", async () => {
    const page = { data: [], links: { next: base + "?page[after]=inq_next" } };
    assertEquals((await list({}, page)).result, { ...page, nextCursor: "inq_next" });
    const existing = { ...page, nextCursor: "original" };
    assertEquals((await list({}, existing)).result, existing);
  });

  it("ignores absent, ambiguous and unrelated next links", async () => {
    for (
      const next of [
        null,
        "?page[after]=",
        "?page[after]=inq_first#fragment",
        "https://[invalid",
        "https://other@api.withpersona.com/api/v1/inquiries?page[after]=a",
        "?page[before]=inq_prev",
        "?page[after]=a&page[after]=b",
        "https://other.example/api/v1/inquiries?page[after]=a",
        "/api/v1/accounts?page[after]=a",
      ]
    ) {
      const page = { data: [], links: { next } };
      assertEquals((await list({}, page)).result, page);
    }
  });
});
