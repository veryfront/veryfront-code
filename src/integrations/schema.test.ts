import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getIntegrationEndpointParamSchema, getIntegrationToolSchema } from "./schema.ts";

describe("IntegrationEndpointParamSchema", () => {
  it("preserves an explicit model-facing default opt-in", () => {
    const parsed = getIntegrationEndpointParamSchema().parse({
      type: "string",
      in: "query",
      description: "SOQL query",
      default: "SELECT Id FROM Case LIMIT 50",
      exposeDefault: true,
    });

    assertEquals(parsed.exposeDefault, true);
  });
});

describe("IntegrationToolSchema kind", () => {
  it("preserves each declared tool effect", () => {
    for (const kind of ["read", "write", "payment", "payment_adjacent", "destructive"]) {
      const tool = getIntegrationToolSchema().parse({
        name: "Example",
        description: "Example tool",
        requiresWrite: true,
        kind,
      });
      assertEquals(tool.kind, kind);
    }
  });

  it("keeps kind optional and rejects unknown effects", () => {
    const tool = { name: "Example", description: "Example tool" };
    assertEquals(getIntegrationToolSchema().parse(tool).kind, undefined);
    assertEquals(getIntegrationToolSchema().safeParse({ ...tool, kind: "unknown" }).success, false);
  });
});
