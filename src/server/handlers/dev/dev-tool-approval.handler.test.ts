import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { recordRequestPeerFromTransport } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { installDevApprovalGate } from "#veryfront/tool/approval-dev-gate.ts";
import { createCtx } from "../request/internal-agent-run.test-helpers.ts";
import { DevToolApprovalHandler } from "./dev-tool-approval.handler.ts";

function decide(body: string) {
  const req = new Request("http://localhost/_veryfront/dev/tool-approvals/" + crypto.randomUUID(), {
    method: "POST",
    body,
    headers: { host: "localhost" },
  });
  recordRequestPeerFromTransport(req, { runtime: "deno", transport: "tcp", hostname: "127.0.0.1" });
  return new DevToolApprovalHandler().handle(req, { ...createCtx(), isLocalProject: true });
}

describe("local approval decisions", () => {
  it("distinguishes malformed, oversized and unknown decisions", async () => {
    const dispose = installDevApprovalGate();
    try {
      assertEquals((await decide("{")).response?.status, 400);
      assertEquals((await decide(JSON.stringify({ decision: "maybe" }))).response?.status, 400);
      assertEquals(
        (await decide(JSON.stringify({ decision: "deny", extra: "a".repeat(1024) }))).response
          ?.status,
        413,
      );
      assertEquals((await decide(JSON.stringify({ decision: "deny" }))).response?.status, 404);
    } finally {
      dispose();
    }
  });
});
