import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getWorkerMCPCallSchema, getWorkerMCPResourcesSchema } from "./worker-registry-protocol.ts";

describe("project MCP worker service protocol", () => {
  it("accepts data for only the named primitive without a caller-controlled source identity", () => {
    const request = { op: "read-resource" as const, id: "profile", params: { id: "alice" } };
    const schema = getWorkerMCPCallSchema();
    assertEquals(schema.parse(request), request);
    for (
      const extra of [{ projectId: "other" }, { releaseId: "other" }, {
        file: "resources/other.ts",
      }]
    ) {
      assert(!schema.safeParse({ ...request, ...extra }).success);
    }
    assert(!schema.safeParse({ ...request, id: "x".repeat(4097) }).success);
  });

  it("validates the bounded resource inventory shape", () => {
    const resource = {
      id: "profile",
      pattern: "/profiles/:id",
      description: "Profile",
      filePattern: "/people/:id",
    };
    const schema = getWorkerMCPResourcesSchema();
    assertEquals(schema.parse([resource]), [resource]);
    assert(!schema.safeParse([{ ...resource, pattern: 123 }]).success);
    assert(!schema.safeParse([{ ...resource, pattern: "x".repeat(4097) }]).success);
    assert(!schema.safeParse(Array.from({ length: 4097 }, () => resource)).success);
  });
});
