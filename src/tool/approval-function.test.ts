import "#veryfront/schemas/_test-setup.ts";
import { describe, it } from "#veryfront/testing/bdd";
import { assertEquals } from "#veryfront/testing/assert";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { list, role, tool } from "./index.ts";
import type {
  ToolApprovalContext,
  ToolApprovalFunction,
  ToolApprovalRequest,
  ToolApprovalStatus,
} from "./approval.ts";
import { createToolsFromHostDefinitions, type HostToolSet } from "./host-tools.ts";

const inputSchema = defineSchema((v) =>
  v.object({ amount: v.number(), note: v.string().optional() })
)();

/** A transfer tool whose approval function is `decide`, counting the calls that ran. */
function transferTool(decide: ToolApprovalFunction, ran: Array<Record<string, unknown>>) {
  return tool({
    id: "transfer_funds",
    description: "Transfer funds",
    inputSchema,
    approval: decide,
    execute: (input) => {
      ran.push(input);
      return Promise.resolve({ ok: true });
    },
  });
}

/** A gate that approves every call, recording what it was asked. */
function approvingGate(asked: ToolApprovalRequest[]) {
  return (request: ToolApprovalRequest) => {
    asked.push(request);
    return Promise.resolve({ approved: true, outcome: "approved" as const });
  };
}

// A tool's code decides per call whether to ask, and whom.
describe("approval function", () => {
  it("asks only for the calls it says need approval, of the approvers it names", async () => {
    const ran: Array<Record<string, unknown>> = [];
    const asked: ToolApprovalRequest[] = [];
    const transfer = transferTool(
      ({ input }) =>
        (input.amount as number) < 10_000
          ? "not-required"
          : { approvers: [list("finance")], stepUpSeconds: 900 },
      ran,
    );
    const context = { requestToolApproval: approvingGate(asked) };

    assertEquals(await transfer.execute({ amount: 500 }, context), { ok: true });
    assertEquals(asked.length, 0);

    assertEquals(await transfer.execute({ amount: 2_000_000 }, context), { ok: true });
    assertEquals(asked.length, 1);
    assertEquals(asked[0]!.policy, { approvers: [list("finance")], stepUpSeconds: 900 });
    assertEquals(asked[0]!.input, { amount: 2_000_000 });
    assertEquals(ran, [{ amount: 500 }, { amount: 2_000_000 }]);
  });

  // There is no default approver (inbox#5942): an answer that names nobody refuses the call.
  it("refuses without asking when it answers 'required' or a policy that names no approvers", async () => {
    const answers: ToolApprovalFunction[] = [
      () => "required" as unknown as ToolApprovalStatus,
      () => ({}) as unknown as ToolApprovalStatus,
      () => ({ stepUpSeconds: 60 }) as unknown as ToolApprovalStatus,
    ];
    for (const decide of answers) {
      const ran: Array<Record<string, unknown>> = [];
      const asked: ToolApprovalRequest[] = [];
      const result = await transferTool(decide, ran).execute({ amount: 1 }, {
        requestToolApproval: approvingGate(asked),
      });
      assertEquals(
        (result as { message?: string }).message,
        "Nobody could be asked to approve the transfer_funds call: its approval policy named no approvers. It did not run.",
      );
      assertEquals([asked.length, ran.length], [0, 0]);
    }
  });

  it("is a gated tool to hosts and wrappers, before any call", () => {
    assertEquals(transferTool(() => "not-required", []).approval, {});
  });

  it("refuses without asking when it denies, saying why", async () => {
    const ran: Array<Record<string, unknown>> = [];
    const asked: ToolApprovalRequest[] = [];
    const transfer = transferTool(
      () => ({ denied: true, reason: "Transfers are frozen until Monday" }),
      ran,
    );
    const result = await transfer.execute({ amount: 1 }, {
      requestToolApproval: approvingGate(asked),
    });
    assertEquals(result, {
      status: "not_approved",
      outcome: "denied",
      tool: "transfer_funds",
      message:
        "Nobody could be asked to approve the transfer_funds call: Transfers are frozen until Monday. It did not run.",
    });
    assertEquals([asked.length, ran.length], [0, 0]);
  });

  it("fails closed when it throws, rejects or answers something else", async () => {
    const answers: Array<[ToolApprovalFunction, string]> = [
      [() => {
        throw new Error("policy service down");
      }, "its approval policy failed."],
      [() => Promise.reject(new Error("down")), "its approval policy failed."],
      [
        () => undefined as unknown as ToolApprovalStatus,
        "its approval policy gave no valid answer.",
      ],
      [() => "maybe" as unknown as ToolApprovalStatus, "its approval policy gave no valid answer."],
      [
        () => ["required"] as unknown as ToolApprovalStatus,
        "its approval policy gave no valid answer.",
      ],
      [
        () => ({ denied: false }) as unknown as ToolApprovalStatus,
        "its approval policy gave no valid answer.",
      ],
      [() => ({ approvers: [] }), "its approval policy gave no valid answer."],
      [
        () => ({ approvers: ["finance"] }) as unknown as ToolApprovalStatus,
        "its approval policy gave no valid answer.",
      ],
      [
        () => ({ stepUpSeconds: -1 }) as unknown as ToolApprovalStatus,
        "its approval policy gave no valid answer.",
      ],
      [
        () => ({ quorum: 2 }) as unknown as ToolApprovalStatus,
        "its approval policy gave no valid answer.",
      ],
      [() => ({ denied: true }), "its approval policy refused it."],
    ];
    for (const [decide, reason] of answers) {
      const ran: Array<Record<string, unknown>> = [];
      const asked: ToolApprovalRequest[] = [];
      const result = await transferTool(decide, ran).execute({ amount: 1 }, {
        requestToolApproval: approvingGate(asked),
      });
      assertEquals(
        (result as { message?: string }).message,
        `Nobody could be asked to approve the transfer_funds call: ${reason} It did not run.`,
      );
      assertEquals([asked.length, ran.length], [0, 0]);
    }
  });

  it("still needs an approval channel when it asks", async () => {
    const transfer = transferTool(() => ({ approvers: [role("admin")] }), []);
    let refused = false;
    try {
      await transfer.execute({ amount: 1 }, {});
    } catch {
      refused = true;
    }
    assertEquals(refused, true);
  });

  it("reads a copy of the arguments, so it cannot change what is approved and run", async () => {
    const ran: Array<Record<string, unknown>> = [];
    const asked: ToolApprovalRequest[] = [];
    const seen: ToolApprovalContext[] = [];
    const transfer = transferTool((context) => {
      seen.push(context);
      context.input.amount = 1;
      return { approvers: [list("finance")] };
    }, ran);
    const controller = new AbortController();
    await transfer.execute({ amount: 2_000_000 }, {
      requestToolApproval: approvingGate(asked),
      userId: "joe",
      agentId: "payments",
      environmentName: "preview",
      abortSignal: controller.signal,
    });
    assertEquals(asked[0]!.input, { amount: 2_000_000 });
    assertEquals(ran, [{ amount: 2_000_000 }]);
    assertEquals(seen[0]!.toolName, "transfer_funds");
    assertEquals(seen[0]!.userId, "joe");
    assertEquals(seen[0]!.agentId, "payments");
    assertEquals(seen[0]!.environmentName, "preview");
    assertEquals(seen[0]!.abortSignal, controller.signal);
  });

  it("does not run a call it lets through once the run is cancelled", async () => {
    const ran: Array<Record<string, unknown>> = [];
    const controller = new AbortController();
    const transfer = transferTool(() => {
      controller.abort(new Error("run cancelled"));
      return "not-required";
    }, ran);
    let cancelled = false;
    try {
      await transfer.execute({ amount: 1 }, { abortSignal: controller.signal });
    } catch {
      cancelled = true;
    }
    assertEquals([cancelled, ran.length], [true, 0]);
  });

  it("asks once when a host definition gates it too", async () => {
    const ran: Array<Record<string, unknown>> = [];
    const asked: ToolApprovalRequest[] = [];
    const inner = transferTool(() => ({ approvers: [role("admin")] }), ran);
    const definitions = {
      transfer: {
        description: "Transfer funds",
        inputSchema,
        approval: { approvers: [role("admin")] },
        execute: inner.execute,
      },
    } as unknown as HostToolSet;
    const tools = createToolsFromHostDefinitions(definitions);
    await tools.transfer!.execute({ amount: 1 }, { requestToolApproval: approvingGate(asked) });
    assertEquals(asked.length, 1);
    assertEquals(ran.length, 1);
  });

  it("keeps its own per-call decision when the tool itself is materialized as a host tool", async () => {
    const ran: Array<Record<string, unknown>> = [];
    const asked: ToolApprovalRequest[] = [];
    const transfer = transferTool(
      ({ input }) =>
        (input.amount as number) < 10_000 ? "not-required" : { approvers: [list("finance")] },
      ran,
    );
    const tools = createToolsFromHostDefinitions({ transfer } as unknown as HostToolSet);
    // Still gated, by the function.
    assertEquals(tools.transfer!.approval, {});
    // No approval channel: a call the function lets run must not need one.
    assertEquals(await tools.transfer!.execute({ amount: 500 }, {}), { ok: true });
    await tools.transfer!.execute({ amount: 2_000_000 }, {
      requestToolApproval: approvingGate(asked),
    });
    assertEquals(asked.map((request) => request.policy.approvers), [[list("finance")]]);
    assertEquals(ran.length, 2);
  });

  it("asks again when the approvers it names differ from the host's grant", async () => {
    const ran: Array<Record<string, unknown>> = [];
    const asked: ToolApprovalRequest[] = [];
    const inner = transferTool(() => ({ approvers: [list("finance")] }), ran);
    const definitions = {
      transfer: {
        description: "Transfer funds",
        inputSchema,
        approval: { approvers: [role("admin")] },
        execute: inner.execute,
      },
    } as unknown as HostToolSet;
    const tools = createToolsFromHostDefinitions(definitions);
    await tools.transfer!.execute({ amount: 1 }, { requestToolApproval: approvingGate(asked) });
    assertEquals(asked.map((request) => request.policy.approvers), [
      [role("admin")],
      [list("finance")],
    ]);
    assertEquals(ran.length, 1);
  });
});
