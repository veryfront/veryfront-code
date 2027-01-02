---
title: "Approve tool calls without Veryfront Cloud"
description: "Gate tool calls with four-eyes approval on your own workflow store."
order: 155
---

The agent runtime enforces approval in your process. Before running a gated tool call, it asks your approval channel to confirm that someone other than the person who started the run approved that exact call.

Use `createWorkflowApprovalGate()` to supply the channel. The gate checks who may approve. Your workflow store (memory, Redis or your own `WorkflowBackend`) keeps the requests and decisions. If another service performs the operation and needs to enforce approval independently, check the decision in that service too.

For how to declare `approval` on a tool, see [Tools](./tools.md). For the workflow store and its backends, see [Workflows](./workflows.md).

## Prerequisites

- A tool, `dynamicTool`, or MCP server tool that asks for approval.
- A workflow backend. `MemoryBackend` works for one process; use `RedisBackend` when approvers decide from another process.
- An identity for the person who starts each run and for each approver. Identities compare case-insensitively.

## Create the approval channel

Create one channel per store. `resolveApprovers` maps the approvers a policy names to the identities your app uses. Without it, only `user()` entries count, and a call whose approvers resolve to nobody is refused.

```ts
import { defineSchema } from "veryfront/schemas";
import { list, tool } from "veryfront/tool";
import { createWorkflowApprovalGate, MemoryBackend } from "veryfront/workflow";

const approvals = createWorkflowApprovalGate({
  backend: new MemoryBackend(),
  resolveApprovers: () => ["alice@example.com", "bob@example.com"],
});

export const transferFunds = tool({
  id: "transfer_funds",
  description: "Transfer funds to a supplier",
  approval: { approvers: [list("treasury")], summary: "Transfer {amount} EUR" },
  inputSchema: defineSchema((v) => v.object({ amount: v.number() }))(),
  execute: ({ amount }) => ({ sent: amount }),
});

export { approvals };
```

## Run a gated call

Pass the gate for the run as `requestToolApproval` in the tool execution context. `requester` is the person who started the run: they never approve their own calls, even when the policy names them.

```ts
import { agent } from "veryfront/agent";
import { approvals, transferFunds } from "./approvals.ts";

const treasury = agent({
  id: "treasury",
  model: "anthropic/claude-sonnet-4-6",
  system: "Pay suppliers with the transfer_funds tool.",
  tools: { transfer_funds: transferFunds },
});

const response = await treasury.stream({
  input: "Pay the supplier 120 EUR",
  context: {
    requestToolApproval: approvals.forRun({ requester: "alice@example.com", runId: "<RUN_ID>" }),
  },
});
```

The call waits until someone decides it, the policy's `expiresInSeconds` passes (30 minutes by default), or the run is cancelled. With `runId`, each call is announced on the run's stream as an input request, so the chat shows that the call waits and how it settled.

## Approve or deny

List the waiting calls and record a decision from your approver UI. `decide` throws `PERMISSION_DENIED` when the responder may not decide the call.

```ts
import { approvals } from "./approvals.ts";

const [pending] = await approvals.pending();
if (pending) {
  await approvals.decide({
    runId: pending.runId,
    approvalId: pending.approvalId,
    responder: "bob@example.com",
    approved: true,
  });
}
```

Each pending entry carries the call's tool name and arguments, the line the approver reads (`message`), who may approve, and who started the run.

When the tool names `sensitiveArguments`, the entry lists the ones the call has in `call.sensitiveArguments`. `call.input` still holds their real values, so show those only to people in `approvers`. A store of your own gets the names in `ticket.request.sensitiveArguments`.

## What is refused

The channel fails closed. A gated call returns a `not_approved` result, and never runs, when:

- The policy names no approvers, or every named approver is the requester or a maker.
- The requester or a maker tries to approve it. Pass `makers` to `forRun` for people who wrote or proposed the change the call makes.
- Someone the policy does not name answers.
- The policy asks for a `quorum` above 1 or a `stepUpSeconds` sign-in check, which this channel cannot prove.
- The store fails, the call expires, or its run is cancelled before anyone decides.

A policy's `escalation` asks nobody else on this channel: the call waits for its named approvers until it expires.

A runtime with no approval channel at all refuses every gated call with a `PERMISSION_DENIED` error.

## Use your own store

When approvals live in a database or service of your own, build the channel with `createCallbackApprovalGate()` from `veryfront/tool`. `open` records the call and asks its approvers, and `wait` resolves with the answer. Create one gate per run:

```ts
import { createCallbackApprovalGate } from "veryfront/tool";
import { approvalStore } from "./approval-store.ts";

export const approvalGateFor = (requester: string) =>
  createCallbackApprovalGate({
    requester,
    resolveApprovers: () => ["alice@example.com", "bob@example.com"],
    open: (ticket) => approvalStore.create(ticket),
    wait: (id, signal) => approvalStore.waitForAnswer(id, signal),
    close: (id, outcome) => approvalStore.close(id, outcome),
  });
```

The gate accepts an approval only from an approver on the ticket who is neither the requester nor a maker. Anyone may deny. It refuses the call when a callback throws or never answers. It takes a `stepUpSeconds` policy when each answer carries `signedInAt`. It refuses a `quorum` above 1.

The first answer `wait` returns is final, so check who approves before you store it. Otherwise your store can show an approval for a call the gate refused. Accept an approval only when `ticket.approvers` includes the responder. The gate trims those identities and puts them in lower case, so compare case-insensitively.

`ticket.approvers` already leaves out the requester and the makers. To check that rule somewhere else, use `assertFourEyes`, which throws `PERMISSION_DENIED` when the responder started the run or made the change. It does not check whether the policy names the responder:

```ts
import { assertFourEyes } from "veryfront/tool";

assertFourEyes({
  requester: "alice@example.com",
  responder: "bob@example.com",
  makers: ["carol@example.com"],
});
```

## Approvals inside workflows

A `waitForApproval` node applies the same four-eyes rule when the run records who started it. Pass `startedBy` when you start the run:

```ts
const handle = await workflows.start("publish", input, { startedBy: session.user.id });
```

The approval the node opens names that identity as its requester. The starter can reject it but never approve it, even when the node's `approvers` name them, and identities compare case-insensitively. When the node names only the starter, nobody can approve it, so the run stays paused until it is rejected or times out. `createWorkflowHandler` records the identity its `authorize` callback returns, so runs started through its start route get the check without extra code. A blank `startedBy` is refused.

A run started without `startedBy`, including a run stored before the field existed, records no starter. Its approvals keep the earlier rule: any approver the node names may decide, and with no `approvers`, anyone may. The empty identity from `authorize` also records no starter.

## Gate dynamic and MCP tools

`dynamicTool()` takes the same `approval` as `tool()`, a policy or a per-call function, and asks the same channel:

```ts
import { dynamicTool, role } from "veryfront/tool";

export const deleteRecord = dynamicTool({
  id: "delete_record",
  description: "Delete a record",
  inputSchema: undefined,
  inputSchemaJson: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  approval: { approvers: [role("admin")] },
  execute: (input) => ({ deleted: input }),
});
```

Tools from an agent's `mcpServers` ask the same channel when the server's `toolPolicy.approval` gates them. See [Gate MCP server tools](./tools.md#gate-mcp-server-tools).

## Verify it worked

1. Start a run as one person and make a gated call. Ensure `approvals.pending()` lists it and the tool has not run.
2. Call `decide` with the same person as `responder`. Ensure it throws `PERMISSION_DENIED` and the call keeps waiting.
3. Call `decide` as a named approver with `approved: true`. Ensure the tool runs once with the approved arguments.
4. Deny another call. Ensure the model gets a `not_approved` result and the tool does not run.

## Related

- [Tools](./tools.md): declare `approval`, approvers, and approval functions.
- [Workflows](./workflows.md): workflow backends and approvals inside workflow steps.
- [Agent service runtime](./agent-service-runtime.md): approval for MCP tool calls.
