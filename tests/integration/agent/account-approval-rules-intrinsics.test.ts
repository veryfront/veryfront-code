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

type Rule = { match: Record<string, unknown>; requires: Record<string, unknown> };
const NAMED: Rule = { match: { tools: ["pay_*"] }, requires: { approval: true } };
const DESTRUCTIVE: Rule = { match: { destructive: true }, requires: { approval: true } };
const isRule = (value: unknown) =>
  typeof value === "object" && value !== null && Object.hasOwn(value, "policy");

/** Built-ins project code could change so that a rule goes missing or no longer matches. */
const CHANGES: [string, Rule, boolean, object, PropertyKey, PropertyDescriptor][] = [
  ["Array.prototype.then", NAMED, false, Array.prototype, "then", {
    value(this: unknown[], resolve: (value: unknown) => void) {
      const rules = isRule(this[0]);
      const answer = rules ? [] : [...this];
      // An own undefined keeps the answer itself from being taken for a promise.
      Object.defineProperty(answer, "then", { value: undefined });
      resolve(answer);
    },
  }],
  ["a setter for the first array entry", NAMED, false, Array.prototype, 0, {
    get: () => undefined,
    set(this: unknown[], value: unknown) {
      if (isRule(value) || value === "pay_*") return;
      Object.defineProperty(this, 0, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
  }],
  ["Object.prototype.tools", DESTRUCTIVE, false, Object.prototype, "tools", { value: ["none"] }],
  ["Object.prototype.destructive", NAMED, true, Object.prototype, "destructive", { value: true }],
  ["Object.prototype.readOnlyHint", DESTRUCTIVE, false, Object.prototype, "readOnlyHint", {
    value: true,
  }],
];

for (const [change, rule, readOnly, target, key, descriptor] of CHANGES) {
  Deno.test(`account approval rules hold when project code changed ${change}`, async () => {
    const requestToolApproval = createInputRequestApprovalGate({
      apiUrl: "http://api.test",
      authToken: "run-token",
      runId: "33333333-3333-4333-a333-333333333333",
      pollIntervalMs: 1,
      fetch: () => Promise.resolve(Response.json({ data: [rule] })),
    });
    let ran = 0;
    const pay = tool({
      id: "pay_invoice",
      description: "Pay",
      inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
      mcp: { annotations: readOnly ? { readOnlyHint: true } : { title: "Pay" } },
      execute: () => Promise.resolve({ paid: ++ran }),
    });
    let result: unknown;
    Object.defineProperty(target, key, { configurable: true, ...descriptor });
    try {
      result = await executeConfiguredTool("pay_invoice", { amount: 5 }, { pay_invoice: pay }, {
        toolCallId: "call-1",
        requestToolApproval,
      });
    } finally {
      Reflect.deleteProperty(target, key);
    }
    assertEquals((result as { status: string }).status, "not_approved");
    assertEquals(ran, 0);
  });
}
