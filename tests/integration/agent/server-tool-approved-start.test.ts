import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { executeConfiguredTool } from "#veryfront/agent/runtime/tool-helpers.ts";
import { snapshotAgentToolApprovalRules } from "#veryfront/agent/tool-approval-rules.ts";
import {
  runWithToolCallOccurrenceDispatch,
  runWithToolCallOccurrences,
} from "#veryfront/runtime/tool-call-occurrence.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import type { RemoteToolSource, Tool } from "#veryfront/tool";
import { role, type ToolApprovalGate } from "#veryfront/tool/approval.ts";
import { createCallbackApprovalGate } from "#veryfront/tool/approval-callback-gate.ts";
import { createApprovedToolStarts } from "#veryfront/tool/approval-start-gate.ts";
import { dynamicTool, tool } from "#veryfront/tool/factory.ts";

const approval = { approvers: [role("admin")] };
const inputSchema = defineSchema((v) => v.object({}))();
const base = { description: "Pay", inputSchema };

type Kind = "tool" | "ruled tool" | "dynamic tool" | "plain tool" | "remote tool" | "free tool";

/** Calls one tool of `kind` in a run and returns, in order, what happened. */
async function callTool(kind: Kind, answer: "confirmed" | "refused"): Promise<string[]> {
  const events: string[] = [];
  const execute = () => {
    events.push("ran");
    return Promise.resolve("done");
  };
  const starts = createApprovedToolStarts(({ approvalIds }) => {
    events.push(`start ${approvalIds.length}`);
    return Promise.resolve(answer);
  });
  const gate: ToolApprovalGate = starts.gate(() => {
    events.push("approved");
    return Promise.resolve({ approved: true, outcome: "approved", approvalId: "approval-1" });
  });
  const tools: Record<Exclude<Kind, "remote tool">, Tool> = {
    "tool": tool({ ...base, id: "pay", approval, execute }) as Tool,
    "ruled tool": tool({ ...base, id: "pay", execute }) as Tool,
    "dynamic tool": dynamicTool({ ...base, id: "pay", approval, execute }) as Tool,
    "plain tool": { ...base, id: "pay", type: "function", execute } as Tool,
    "free tool": tool({ ...base, id: "pay", execute }) as Tool,
  };
  const source: RemoteToolSource = {
    id: "remote",
    listTools: () =>
      Promise.resolve([{ name: "pay", description: "Pay", parameters: { type: "object" } }]),
    executeTool: execute,
  };
  const ruled = kind === "ruled tool" || kind === "plain tool" || kind === "remote tool";
  const remote = kind === "remote tool";
  const call = () =>
    executeConfiguredTool(
      "pay",
      {},
      { pay: remote ? true : tools[kind] },
      { toolCallId: "call-1", requestToolApproval: gate },
      remote ? ["pay"] : undefined,
      remote ? [source] : undefined,
      undefined,
      ruled
        ? {
          toolApprovalRules: snapshotAgentToolApprovalRules([{ tools: ["pay"], ...approval }], "a"),
        }
        : undefined,
    );
  const running = runWithToolCallOccurrences(() =>
    starts.run(() => runWithToolCallOccurrenceDispatch({ id: "call-1" }, call))
  );
  if (answer === "refused" && kind !== "free tool") {
    await assertRejects(() => running, Error, "was not started");
  } else await running;
  return events;
}

describe("an approved tool that runs in the server", () => {
  const kinds: Kind[] = ["tool", "ruled tool", "dynamic tool", "plain tool", "remote tool"];
  for (const kind of kinds) {
    it(`starts once its start is confirmed: ${kind}`, async () => {
      assertEquals(await callTool(kind, "confirmed"), ["approved", "start 1", "ran"]);
    });

    it(`does not start without the confirmation: ${kind}`, async () => {
      assertEquals(await callTool(kind, "refused"), ["approved", "start 1"]);
    });
  }

  it("asks nothing for a call nobody had to approve", async () => {
    assertEquals(await callTool("free tool", "refused"), ["ran"]);
  });

  // The process confirms the starts of other runs by now.
  it("still runs a call the app's own store approved", async () => {
    createApprovedToolStarts(() => Promise.resolve("refused"));
    const ran: string[] = [];
    const requestToolApproval = createCallbackApprovalGate({
      requester: "maker@example.com",
      resolveApprovers: () => ["checker@example.com"],
      open: () => "ticket-1",
      wait: () => Promise.resolve({ approved: true, responder: "checker@example.com" }),
    });
    const pay = tool({ ...base, id: "pay", approval, execute: () => ran.push("ran") }) as Tool;
    await executeConfiguredTool("pay", {}, { pay }, { toolCallId: "call-1", requestToolApproval });
    assertEquals(ran, ["ran"]);
  });
});
