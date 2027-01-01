import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HandlerContext } from "../../types.ts";
import { executeKnowledgeIngestRun } from "./knowledge-ingest.ts";

function runIngest(config: Record<string, unknown>, signal = new AbortController().signal) {
  const events: string[] = [];
  const result = executeKnowledgeIngestRun({
    request: {
      runId: "ingest-run",
      projectId: "project-1",
      kind: "task",
      target: "task:knowledge-ingest",
      config,
    },
    ctx: { projectId: "project-1", proxyToken: "test-token" } as HandlerContext,
    req: new Request("https://example.test/execute"),
    signal,
    onExecutionOwned: () => events.push("owned"),
  }, () => {
    events.push("progress");
    return undefined;
  });
  return { events, result };
}

describe("knowledge ingest execution", () => {
  for (
    const [config, message] of [
      [
        { paths: ["uploads/guide.md"], path_prefix: "uploads/" },
        "Use upload paths or upload prefix, not both.",
      ],
      [
        { mode: "index_existing_canonical" },
        "Existing canonical indexing requires file_path",
      ],
    ] as const
  ) {
    it(`rejects invalid input before taking ownership: ${message}`, async () => {
      const { events, result } = runIngest(config);
      const response = await result;
      assertEquals(response.success, false);
      assertStringIncludes(response.error!, message);
      assertEquals(response.logs, null);
      assertEquals(response.retryable, undefined);
      assertEquals(events, []);
    });
  }

  it("propagates cancellation before taking ownership or starting progress", async () => {
    const reason = new Error("cancelled");
    const { events, result } = runIngest({}, AbortSignal.abort(reason));
    assertStrictEquals(await assertRejects(() => result), reason);
    assertEquals(events, []);
  });
});
