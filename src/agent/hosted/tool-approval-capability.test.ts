import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { setRunHoldProvider } from "#veryfront/agent/runtime/run-hold.ts";
import {
  getHostedToolApprovalCapability,
  registerHostedToolApprovalCapability,
} from "./tool-approval-capability.ts";

describe("agent/hosted/tool-approval-capability", () => {
  afterEach(() => setRunHoldProvider(undefined));

  it("holds the run's session while the approval waits, and releases it once decided", async () => {
    const events: string[] = [];
    setRunHoldProvider((runId) => {
      events.push(`hold ${runId}`);
      return () => events.push(`release ${runId}`);
    });
    const carrier = { runId: "synthetic-run" };
    registerHostedToolApprovalCapability(carrier, {
      apiUrl: "https://api.example.test",
      authToken: "synthetic-host-only-approval",
      runId: "synthetic-run",
      fetch: (_url, init) => {
        events.push("request");
        const body = JSON.parse(String(init?.body));
        return Promise.resolve(Response.json({
          ...body,
          input_request_id: crypto.randomUUID(),
          status: "submitted",
          response: {
            values: { decision: "approve" },
            actor: { type: "human", id: "checker" },
          },
        }, { status: 201 }));
      },
    });

    const gate = getHostedToolApprovalCapability(carrier, "synthetic-run");
    const decision = await gate?.({
      toolName: "transfer_funds",
      input: { amount: 120 },
      policy: {},
    });

    assertEquals(decision?.approved, true);
    assertEquals(events, ["hold synthetic-run", "request", "release synthetic-run"]);
  });
});
