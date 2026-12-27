import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/testing/deno-compat.ts";
import {
  getHostedProjectToolApprovalCapability,
  registerHostedToolApprovalCapability,
} from "#veryfront/agent/hosted/tool-approval-capability.ts";

/** Has one call of a managed run approved, and returns the platform paths that were asked. */
async function approveOneCall(): Promise<string[]> {
  const asked: string[] = [];
  const carrier = { runId: "run-1" };
  registerHostedToolApprovalCapability(carrier, {
    apiUrl: "https://api.example.test",
    authToken: "run-token",
    runId: "run-1",
    fetch: (url, init) => {
      asked.push(new URL(String(url)).pathname);
      const body = JSON.parse(String(init?.body));
      return Promise.resolve(
        body.attempt_id ? Response.json({ attempt_id: body.attempt_id }) : Response.json({
          ...body,
          input_request_id: crypto.randomUUID(),
          status: "submitted",
          response: { values: { decision: "approve" }, actor: { type: "human", id: "checker" } },
        }, { status: 201 }),
      );
    },
  });
  const gate = getHostedProjectToolApprovalCapability(carrier, "run-1", (held) => held)!;
  const decision = await gate({ toolName: "pay", toolCallId: "call-1", input: {}, policy: {} });
  assertEquals(decision.approved, true);
  return asked;
}

describe("CONFIRM_APPROVED_TOOL_STARTS in managed runs", () => {
  afterEach(() => deleteEnv("CONFIRM_APPROVED_TOOL_STARTS"));

  it("asks for no confirmation by default", async () => {
    assertEquals(await approveOneCall(), ["/runs/run-1/input-requests"]);
  });

  it("has the platform confirm the start of an approved call when set", async () => {
    setEnv("CONFIRM_APPROVED_TOOL_STARTS", "1");
    assertEquals(await approveOneCall(), [
      "/runs/run-1/input-requests",
      "/runs/run-1/approved-calls/start",
    ]);
  });
});
