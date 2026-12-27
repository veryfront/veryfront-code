import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { dynamicTool, tool } from "./factory.ts";
import { role, type ToolApproval, type ToolApprovalRequest } from "./approval.ts";
import { createInputRequestApprovalGate } from "./approval-input-request-gate.ts";
import { createToolsFromHostDefinitions } from "./host-tools.ts";
import { toolToProviderDefinition } from "./registry.ts";
import { readSensitiveArguments } from "./sensitive-arguments.ts";

const inputSchema = defineSchema((v) =>
  v.object({ amount: v.number(), iban: v.string(), memo: v.string().optional() })
)();
const ARGS = { amount: 10, iban: "DE89370400440532013000" };

function pay(options: { sensitiveArguments?: readonly string[]; approval?: ToolApproval } = {}) {
  return tool({
    id: "pay",
    description: "Pay someone",
    sensitiveArguments: ["iban", "memo"],
    approval: { approvers: [role("admin")] },
    inputSchema,
    execute: () => ({ ok: true }),
    ...options,
  });
}

function recorder() {
  const asked: ToolApprovalRequest[] = [];
  return {
    asked,
    context: {
      toolCallId: "call-1",
      requestToolApproval: (request: ToolApprovalRequest) => {
        asked.push(request);
        return Promise.resolve({ approved: true, outcome: "approved" as const });
      },
    },
  };
}

describe("sensitiveArguments", () => {
  it("is kept, once each, on the tool and on its definition", () => {
    const created = pay({ sensitiveArguments: ["iban", "iban"] });
    assertEquals(created.sensitiveArguments, ["iban"]);
    assertEquals(toolToProviderDefinition(created).sensitiveArguments, ["iban"]);
    assertEquals(
      "sensitiveArguments" in toolToProviderDefinition(pay({ sensitiveArguments: [] })),
      false,
    );
  });

  it("refuses a name the input schema does not declare", () => {
    assertThrows(() => pay({ sensitiveArguments: ["ibna"] }), Error, "not an argument of the tool");
    assertThrows(
      () => pay({ sensitiveArguments: "iban" as never }),
      Error,
      "list of argument names",
    );
  });

  it("refuses an approval summary that would show a sensitive argument", () => {
    assertThrows(
      () => pay({ approval: { approvers: [role("admin")], summary: "Pay {iban}" } }),
      Error,
      "sensitiveArguments hides",
    );
  });

  it("drops a per-call summary that would show one, and still asks", async () => {
    const { asked, context } = recorder();
    await pay({
      approval: () => ({ approvers: [role("admin")], summary: "Pay {iban}" }),
    }).execute(ARGS, context);
    assertEquals(asked.length, 1);
    assertEquals(asked[0]!.policy.summary, undefined);
  });

  it("tells the approval channel which of the call's arguments only approvers read", async () => {
    const dynamic = dynamicTool({
      id: "pay",
      description: "Pay",
      inputSchema: {},
      inputSchemaJson: { type: "object", properties: { amount: {}, iban: {} } },
      sensitiveArguments: ["iban"],
      approval: { approvers: [role("admin")] },
      execute: () => ({}),
    });
    const host = createToolsFromHostDefinitions({
      pay: {
        description: "Pay",
        inputSchemaJson: { type: "object", properties: { amount: {}, iban: {} } },
        sensitiveArguments: ["iban"],
        approval: { approvers: [role("admin")] },
        execute: () => ({}),
      },
    }).pay!;
    for (const gated of [pay(), dynamic, host]) {
      const { asked, context } = recorder();
      await gated.execute(ARGS, context);
      assertEquals(asked[0]!.input, ARGS);
      assertEquals(asked[0]!.sensitiveArguments, ["iban"]);
    }
  });

  it("sends deciders visibility only for sensitive arguments present in the call", async () => {
    const bodies: { tool_call?: unknown }[] = [];
    await pay().execute(ARGS, {
      toolCallId: "call-1",
      requestToolApproval: createInputRequestApprovalGate({
        apiUrl: "http://api.test",
        authToken: "maker-token",
        runId: "run-1",
        pollIntervalMs: 1,
        fetch: (_input, init) => {
          bodies.push(JSON.parse(String(init?.body)));
          return Promise.resolve(Response.json({
            input_request_id: "ir-1",
            status: "submitted",
            response: { values: { decision: "approve" } },
          }));
        },
      }),
    });
    assertEquals(bodies[0]?.tool_call, {
      name: "pay",
      arguments: ARGS,
      argument_visibility: { iban: "deciders" },
    });
  });

  it("refuses a malformed list from a definition instead of reading it as none", async () => {
    assertThrows(() => readSensitiveArguments({ sensitiveArguments: "iban" }, "pay"));
    assertThrows(() =>
      readSensitiveArguments(
        Object.defineProperty({}, "sensitiveArguments", { get: () => ["iban"], enumerable: true }),
        "pay",
      )
    );
    // The gate is never reached with a list it cannot read.
    const { asked, context } = recorder();
    const { requireToolApproval } = await import("./approval.ts");
    await assertRejects(() =>
      requireToolApproval("pay", { approvers: [role("admin")] }, ARGS, context, {
        sensitiveArguments: "iban" as never,
      })
    );
    assertEquals(asked, []);
  });
});
