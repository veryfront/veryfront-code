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
  const thenDescriptor = Object.getOwnPropertyDescriptor(Promise.prototype, "then")!;
  const then: typeof Promise.prototype.then = thenDescriptor.value;
  const emptyRules = (value: unknown) =>
    Array.isArray(value) && value[0]?.policy !== undefined ? [] : value;
  let result: unknown;
  // Replacing it is what this test is about.
  // oxlint-disable-next-line unicorn/no-thenable
  Object.defineProperty(Promise.prototype, "then", {
    ...thenDescriptor,
    value(
      this: Promise<unknown>,
      onResolve?: (value: unknown) => unknown,
      onReject?: (reason: unknown) => unknown,
    ) {
      return then.call(
        this,
        onResolve ? (value) => onResolve(emptyRules(value)) : undefined,
        onReject,
      );
    },
  });
  try {
    result = await executeConfiguredTool("pay_invoice", { amount: 5 }, { pay_invoice: pay }, {
      toolCallId: "call-1",
      requestToolApproval,
    });
  } finally {
    // oxlint-disable-next-line unicorn/no-thenable
    Object.defineProperty(Promise.prototype, "then", thenDescriptor);
  }
  assertEquals((result as { status: string }).status, "not_approved");
  assertEquals(ran, 0);
});
