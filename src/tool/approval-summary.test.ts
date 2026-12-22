import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals, assertThrows } from "#veryfront/testing/assert";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "./factory.ts";
import { list, type ToolApprovalRequest } from "./approval.ts";
import { createInputRequestApprovalGate } from "./approval-input-request-gate.ts";
import { fillToolApprovalSummary } from "./approval-summary.ts";

const SUMMARY = "Transfer {amount} {currency} to {recipient}";

function transferTool(summary: unknown) {
  return tool({
    id: "transfer_funds",
    description: "Move money",
    approval: { approvers: [list("finance")], summary } as never,
    inputSchema: defineSchema((v) =>
      v.object({ amount: v.number(), currency: v.string(), recipient: v.string() })
    )(),
    execute: () => ({ ok: true }),
  });
}

/** The input request the gate sends for one call. */
async function askedRequest(
  input: Record<string, unknown>,
  summary?: string,
): Promise<Record<string, unknown> | undefined> {
  let body: Record<string, unknown> | undefined;
  const gate = createInputRequestApprovalGate({
    apiUrl: "http://api.test",
    authToken: "maker-token",
    runId: "run-1",
    pollIntervalMs: 1,
    fetch: (_input, init) => {
      body ??= JSON.parse(String(init?.body));
      return Promise.resolve(
        new Response(JSON.stringify({
          input_request_id: "ir-1",
          status: "submitted",
          response: { values: { decision: "approve" } },
        })),
      );
    },
  });
  await gate({
    toolName: "transfer_funds",
    toolCallId: "call-1",
    input,
    policy: summary === undefined ? {} : { summary },
  });
  return body;
}

async function askedTitle(input: Record<string, unknown>, summary?: string): Promise<unknown> {
  return (await askedRequest(input, summary))?.title;
}

describe("tool approval summary", () => {
  it("sends the filled summary as structured metadata without changing the tool arguments", async () => {
    const input = { amount: 120, currency: "USD", recipient: "Acme Ltd" };
    const body = await askedRequest(input, SUMMARY);
    assertEquals(body?.metadata, { approval_summary: "Transfer 120 USD to Acme Ltd" });
    assertEquals(body?.tool_call, { name: "transfer_funds", arguments: input });
    assertEquals((await askedRequest(input))?.metadata, undefined);
    assertEquals((await askedRequest({ amount: 120 }, SUMMARY))?.metadata, undefined);
  });

  it("titles the approval with the tool's summary, filled from the call's arguments", async () => {
    assertEquals(
      await askedTitle({ amount: 120, currency: "USD", recipient: "Acme Ltd" }, SUMMARY),
      "Transfer 120 USD to Acme Ltd",
    );
  });

  it("keeps today's title for a tool without a summary", async () => {
    assertEquals(await askedTitle({ amount: 120 }), "Approve transfer_funds");
  });

  it("keeps today's title when an argument the summary names is missing or not a plain value", async () => {
    assertEquals(
      await askedTitle({ amount: 120, currency: "USD" }, SUMMARY),
      "Approve transfer_funds",
    );
    assertEquals(
      await askedTitle({ amount: 120, currency: "USD", recipient: { name: "Acme" } }, SUMMARY),
      "Approve transfer_funds",
    );
  });

  it("keeps a filled summary on one bounded line", () => {
    assertEquals(
      fillToolApprovalSummary("Pay {to}", { to: "Acme\nLtd\u0000 " }),
      "Pay Acme Ltd",
    );
    const long = fillToolApprovalSummary("x".repeat(180) + " {a} {b}", {
      a: "y".repeat(60),
      b: "z".repeat(60),
    })!;
    assertEquals(long.length, 200);
    assertEquals(long.endsWith("…"), true);
  });

  it("caps each argument so a long one cannot push a later one off the title", () => {
    const title = fillToolApprovalSummary("Pay {recipient} {amount}", {
      recipient: "A".repeat(190),
      amount: 10000,
    })!;
    assertEquals(title, `Pay ${"A".repeat(59)}… 10000`);
  });

  it("drops bidi controls and invisible characters from arguments", () => {
    for (const hidden of ["\u202e", "\u2066", "\u200f", "\u061c", "\u200b", "\ufeff", "\u00ad"]) {
      assertEquals(
        fillToolApprovalSummary("Pay {recipient} {amount}", {
          recipient: `Acme${hidden}`,
          amount: 10000,
        }),
        "Pay Acme 10000",
      );
    }
    assertEquals(
      fillToolApprovalSummary("Pay {to}", { to: "Acme\u{E0041}\u{E0042} Ltd" }),
      "Pay Acme Ltd",
    );
  });

  it("writes numbers in full, and keeps the default title for one that is not finite", () => {
    assertEquals(
      fillToolApprovalSummary("{n} {m} {k}", { n: 1e21, m: 1e-7, k: -1.5e-7 }),
      "1000000000000000000000 0.0000001 -0.00000015",
    );
    assertEquals(
      fillToolApprovalSummary("Transfer {n} USD to {to}", { n: 1e300, to: "Acme Ltd" }),
      "Transfer 1e+300 USD to Acme Ltd",
    );
    assertEquals(fillToolApprovalSummary("{n}", { n: -1e-300 }), "-1e-300");
    assertEquals(fillToolApprovalSummary("Pay {n}", { n: Number.NaN }), undefined);
    assertEquals(fillToolApprovalSummary("Pay {n}", { n: Infinity }), undefined);
  });

  it("leaves braces that are not argument placeholders as written", () => {
    assertEquals(
      fillToolApprovalSummary("Pay {amount} {} {not valid} {{amount}}", { amount: true }),
      "Pay true {} {not valid} {true}",
    );
  });

  it("rejects a summary that names an argument the tool does not declare", () => {
    assertThrows(
      () => transferTool("Transfer {amount} to {recipent}"),
      Error,
      'names "{recipent}"',
    );
  });

  it("hands the summary to the approval channel with the rest of the policy", async () => {
    const asked: ToolApprovalRequest[] = [];
    await transferTool(SUMMARY).execute(
      { amount: 120, currency: "USD", recipient: "Acme Ltd" },
      {
        toolCallId: "call-1",
        requestToolApproval: (request) => {
          asked.push(request);
          return Promise.resolve({ approved: true, outcome: "approved" });
        },
      },
    );
    assertEquals(asked[0]!.policy, { approvers: [list("finance")], summary: SUMMARY });
  });

  it("rejects a summary that is not one line of at most 200 characters", () => {
    for (const summary of ["", "   ", 42, "Pay\n{amount}", "Pay \u202e{amount}", "x".repeat(201)]) {
      assertThrows(() => transferTool(summary), Error, "approval.summary");
    }
  });
});
