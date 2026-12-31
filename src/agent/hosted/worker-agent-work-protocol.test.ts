import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  getWorkerAgentWorkInputSchema,
  getWorkerKnowledgeSearchSchema,
  getWorkerSandboxRequestSchema,
} from "./worker-agent-work-protocol.ts";

describe("worker request boundaries", () => {
  it("requires explicit approval state and rejects credentials in tool context", () => {
    const schema = getWorkerAgentWorkInputSchema();
    const call = { op: "call-tool" as const, exportName: "lookup", context: { runId: "run" } };
    assert(!schema.safeParse(call).success);
    assert(!schema.safeParse({ ...call, approved: "false" }).success);
    for (const approved of [false, true]) {
      const request = { ...call, approved };
      assertEquals(schema.parse(request), request);
      assert(
        !schema.safeParse({ ...request, context: { ...call.context, authToken: "unexpected" } })
          .success,
      );
    }
  });
  it("rejects worker-supplied headers, unsupported methods and oversized paths", () => {
    const schema = getWorkerSandboxRequestSchema();
    const request = { method: "POST", path: "a".repeat(16384) };
    assert(schema.safeParse(request).success);
    for (const change of [{ headers: {} }, { method: "CONNECT" }, { path: request.path + "a" }]) {
      assert(!schema.safeParse({ ...request, ...change }).success);
    }
  });
  it("bounds the knowledge directory and refuses overrides outside the search contract", () => {
    const schema = getWorkerKnowledgeSearchSchema();
    const input = { query: "docs" };
    const config = { contentDir: "a".repeat(4096) };
    assert(schema.safeParse({ input, config }).success);
    assert(!schema.safeParse({ input, config: { contentDir: config.contentDir + "a" } }).success);
    assert(!schema.safeParse({ input, config: { ...config, projectId: "other" } }).success);
  });
});
