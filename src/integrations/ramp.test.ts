import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const ramp = connectors.find((connector) => connector.name === "ramp");
const page = { page_size: 10, start: "next+/=", user_id: "owner" };
const item = { id: "record" };
const cards = {
  data: [item],
  page: { next: "https://api.ramp.com/developer/v1/cards/virtual?start=cursor" },
};
const cases: {
  name: string;
  path: string;
  id?: string;
  query?: Record<string, unknown>;
  result: Record<string, unknown>;
}[] = [
  {
    name: "list_physical_cards",
    path: "cards/physical",
    query: {
      ...page,
      display_name: "Travel & meals",
      include_activated_only: false,
      include_terminated_only: true,
    },
    result: { data: [item], page: { next: null } },
  },
  { name: "get_physical_card", path: "cards/physical", id: "cardId", result: item },
  {
    name: "list_virtual_cards",
    path: "cards/virtual",
    query: { ...page, entity_id: "entity", is_terminated: false },
    result: cards,
  },
  { name: "get_virtual_card", path: "cards/virtual", id: "cardId", result: item },
  { name: "get_reimbursement", path: "reimbursements", id: "reimbursementId", result: item },
  { name: "list_roles", path: "roles", result: { data: [{ ...item, name: "Reviewer" }] } },
];

describe("Ramp reads", () => {
  it("uses only the existing read scopes and declares every tool as a read", () => {
    assert(ramp);
    assertEquals(ramp.auth.scopes, [
      "transactions:read",
      "cards:read",
      "users:read",
      "reimbursements:read",
    ]);
    for (const tool of ramp.tools) {
      assertEquals(tool.kind, "read", tool.id);
      assertEquals(tool.requiresWrite, false, tool.id);
      assertEquals(tool.endpoint?.method, "GET", tool.id);
    }
  });

  for (const { name, path, id, query, result } of cases) {
    it(`executes ${name} with Ramp's path and filters`, async () => {
      const toolId = `ramp__${name}`;
      const tool = ramp?.tools.find((candidate) => candidate.id === toolId);
      assert(tool?.endpoint, `Missing ${toolId}`);
      const endpoint = tool.endpoint;
      assertEquals(toolDefinition({ ...tool, id: toolId }, endpoint, []).annotations, {
        readOnlyHint: true,
        destructiveHint: false,
      });
      let calls = 0;
      const invoke = (args: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "ramp",
          toolId,
          endpoint,
          args,
          authHeaders: {},
          allowedOrigin: "https://api.ramp.com",
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.pathname, `/developer/v1/${path}${id ? "/record" : ""}`);
            assertEquals(
              [...url.searchParams].sort(),
              Object.entries(query ?? {}).map(([key, value]) => [key, String(value)]).sort(),
            );
            return Promise.resolve(Response.json(result));
          },
        });
      assertEquals(await invoke(id ? { [id]: item.id } : query ?? {}), result);
      if (id) {
        await assertRejects(() => invoke({}), Error, `"${id}" is required`);
        await assertRejects(() => invoke({ [id]: 1 }), Error, `"${id}" must have type "string"`);
      }
      assertEquals(calls, 1);
    });
  }
});
