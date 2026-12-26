import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import { executeConfiguredTool } from "#veryfront/agent/runtime/tool-helpers.ts";

Deno.test("account approval rules hold when project code replaced Promise.prototype.then", async () => {
  const requestToolApproval = createInputRequestApprovalGate({
    apiUrl: "http://api.test",
    authToken: "run-token",
    runId: "33333333-3333-4333-a333-333333333333",
    pollIntervalMs: 1,
    fetch: () =>
      Promise.resolve(Response.json({
        data: [{ match: { tools: ["pay_*"] }, requires: { approval: true } }],
      })),
  });
  let ran = 0;
  const pay = tool({
    id: "pay_invoice",
    description: "Pay",
    inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
    execute: () => Promise.resolve({ paid: ++ran }),
  });
  const then = Promise.prototype.then;
  let result: unknown;
  Promise.prototype.then = function (this: Promise<unknown>, onResolve, onReject) {
    const emptyRules = (value: unknown) =>
      Array.isArray(value) && value[0]?.policy !== undefined ? [] : value;
    return then.call(
      this,
      onResolve ? (value) => onResolve(emptyRules(value)) : onResolve,
      onReject,
    );
  } as typeof then;
  try {
    result = await executeConfiguredTool("pay_invoice", { amount: 5 }, { pay_invoice: pay }, {
      toolCallId: "call-1",
      requestToolApproval,
    });
  } finally {
    Promise.prototype.then = then;
  }
  assertEquals((result as { status: string }).status, "not_approved");
  assertEquals(ran, 0);
});
