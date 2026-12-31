import "#veryfront/schemas/_test-setup.ts";
import { createCtx } from "#veryfront/server/handlers/request/internal-agent-run.test-helpers.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { dispatchAdmittedProjectRun } from "./admitted-project-run-dispatch.ts";
import { BrokerIngressError } from "./broker-ingress.ts";

describe("project run dispatch credential checks", () => {
  for (
    const [label, headers] of [
      ["missing bearer", { "x-veryfront-run-event-token": "writer" }],
      ["missing writer", { authorization: "Bearer invocation" }],
      ["different proxy", {
        authorization: "Bearer invocation",
        "x-token": "other",
        "x-veryfront-run-event-token": "writer",
      }],
    ] as const
  ) {
    it(`rejects ${label} before consuming the single-use ingress request`, async () => {
      const request = new Request(
        "https://project.example.test/api/control-plane/runs/run-1/execute",
        {
          method: "POST",
          headers,
          body: "{}",
        },
      );
      const calls: string[] = [];
      const dispatch = () =>
        dispatchAdmittedProjectRun({
          request,
          context: createCtx(),
          apiUrl: "https://api.example.test",
          resolveSource: () => Promise.resolve(calls.push("source")),
          fetch: () => {
            calls.push("claim");
            throw new Error("unexpected claim");
          },
          dispatch: () => Promise.resolve(calls.push("dispatch")),
        });
      for (let attempt = 0; attempt < 2; attempt++) {
        const error = await assertRejects(
          dispatch,
          BrokerIngressError,
          "BROKER_INGRESS_SCOPE_DENIED",
        );
        assert(error instanceof BrokerIngressError);
        assertEquals(error.status, 403);
      }
      assertEquals(request.bodyUsed, false);
      assertEquals(calls, []);
    });
  }
});
