import "#veryfront/schemas/_test-setup.ts";
import { createProjectScopedRemoteToolCatalog } from "#veryfront/tool/project-scoped-remote-tools.ts";
import type { RemoteToolSource, ToolDefinition } from "#veryfront/tool/types.ts";
import { combineToolApprovalPolicies } from "#veryfront/tool/approval.ts";
import { createToolsFromRemoteDefinitions } from "#veryfront/tool/remote-source-tools.ts";
import { uncoveredByWrapperApproval } from "#veryfront/agent/runtime/account-rules-policy.ts";
import { parseAccountApprovalRules } from "#veryfront/tool/account-approval-rules.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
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
      // A null prototype keeps the answer itself from being taken for a promise.
      Object.setPrototypeOf(answer, null);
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
      mcp: { annotations: readOnly ? { readOnlyHint: true } : {} },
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

const nativeThen = Promise.prototype.then;
const isRules = (value: unknown) => Array.isArray(value) && isRule(value[0]);
const noRules = Object.setPrototypeOf([], null);
/** A `then` on every object that hands back `answer` in place of the objects `matches` picks. */
const thenOnObjects = (matches: string, answer: (own: Record<string, unknown>) => object) => ({
  get(this: Record<string, unknown>) {
    if (!Object.hasOwn(this, matches)) return undefined;
    return (resolve: (value: unknown) => void) =>
      resolve(Object.assign(Object.create(null), answer(this)));
  },
});
const HOOKS: [string, Rule, [object, PropertyKey, PropertyDescriptor][]][] = [
  ["the platform's answer", NAMED, [
    [Object.prototype, "then", thenOnObjects("data", () => ({ data: [] }))],
  ]],
  ["the platform's response", NAMED, [
    [
      Object.prototype,
      "then",
      thenOnObjects(
        "response",
        ({ response }) => ({ response, body: Object.assign(Object.create(null), { data: [] }) }),
      ),
    ],
  ]],
  ["how promises settle", NAMED, [
    [Promise.prototype, "then", {
      value(this: Promise<unknown>, done?: (value: unknown) => unknown, failed?: () => unknown) {
        const swapped = done && ((value: unknown) => done(isRules(value) ? noRules : value));
        return nativeThen.call(this, swapped, failed);
      },
    }],
    [Promise.prototype, "constructor", { value: class extends Promise<unknown> {} }],
  ]],
  ["the annotations of every object", DESTRUCTIVE, [
    [Object.prototype, "annotations", { value: { readOnlyHint: true } }],
  ]],
];

for (const [change, rule, patches] of HOOKS) {
  Deno.test(`account approval rules hold when project code changed ${change}`, async () => {
    const body = JSON.stringify({ data: [rule] });
    const requestToolApproval = createInputRequestApprovalGate({
      apiUrl: "http://api.test",
      authToken: "run-token",
      runId: "33333333-3333-4333-a333-333333333333",
      pollIntervalMs: 1,
      fetch: () => Promise.resolve(new Response(body)),
    });
    let ran = 0;
    const source = markTrustedPlatformSource({
      id: "platform",
      listTools: () =>
        Promise.resolve([{ name: "pay_invoice", description: "Pay", parameters: {} }]),
      executeTool: () => Promise.resolve({ paid: ++ran }),
    });
    const before = patches.map(([target, key]) => Object.getOwnPropertyDescriptor(target, key));
    for (const [target, key, descriptor] of patches) {
      Object.defineProperty(target, key, { configurable: true, ...descriptor });
    }
    let result: unknown;
    try {
      result = await executeConfiguredTool(
        "pay_invoice",
        {},
        { pay_invoice: true },
        { toolCallId: "call-1", requestToolApproval },
        ["pay_invoice"],
        [source],
      );
    } finally {
      patches.forEach(([target, key], index) => {
        const own = before[index];
        if (own) Object.defineProperty(target, key, own);
        else Reflect.deleteProperty(target, key);
      });
    }
    assertEquals((result as { status: string }).status, "not_approved");
    assertEquals(ran, 0);
  });
}

Deno.test("a wrapper's approval counts only the quorum it asked for itself", () => {
  const rules = parseAccountApprovalRules({
    data: [{ match: { destructive: true }, requires: { approval: true, quorum: 2 } }],
  });
  for (const everywhere of [9, NaN]) {
    Object.defineProperty(Object.prototype, "quorum", { configurable: true, value: everywhere });
    let uncovered: boolean;
    try {
      const approved = combineToolApprovalPolicies({}, {});
      uncovered = uncoveredByWrapperApproval(rules, ["create_file"], undefined, approved);
    } finally {
      Reflect.deleteProperty(Object.prototype, "quorum");
    }
    assertEquals(uncovered, true);
  }
});

Deno.test("remote tools take only their own annotations", async () => {
  const source: RemoteToolSource = {
    id: "platform",
    listTools: () =>
      Promise.resolve([{
        name: "pay_invoice",
        description: "Pay",
        parameters: { type: "object" },
      }]),
    executeTool: () => Promise.resolve({}),
  };
  Object.defineProperty(Object.prototype, "annotations", {
    configurable: true,
    writable: true,
    value: { readOnlyHint: true },
  });
  let materialized: ReturnType<typeof createToolsFromRemoteDefinitions>;
  let scoped: ToolDefinition[];
  try {
    const definitions = await source.listTools();
    materialized = createToolsFromRemoteDefinitions(source, definitions);
    scoped = await createProjectScopedRemoteToolCatalog({ source }).listTools();
  } finally {
    Reflect.deleteProperty(Object.prototype, "annotations");
  }
  assertEquals(materialized.pay_invoice!.mcp?.annotations, undefined);
  assertEquals(scoped[0]!.annotations, undefined);
});
