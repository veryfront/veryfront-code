import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  createProjectToolApprovalReceiver,
  handleProjectToolApproval,
  PROJECT_TOOL_APPROVAL_DECISION,
  PROJECT_TOOL_APPROVAL_REQUEST,
} from "./project-tool-approval.ts";
import type { ToolExecutionContext, ToolExecutionDataEvent } from "#veryfront/tool/types.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { tool } from "#veryfront/tool/factory.ts";
import { user } from "#veryfront/tool/approval.ts";
import { createToolsFromHostDefinitions } from "#veryfront/tool/host-tools.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import type { ToolApprovalDecision } from "#veryfront/tool/approval.ts";

const binding = {
  allocationId: "approval-allocation",
  invocationId: "approval-invocation",
  generation: 1,
};
const operationContext = () => ({
  binding,
  signal: new AbortController().signal,
  deadline: Date.now() + 30_000,
});
const request = {
  toolName: "project-transfer",
  toolCallId: "call-1",
  input: { amount: 12 },
  policy: {},
};
const approved: ToolApprovalDecision = {
  approved: true,
  outcome: "approved",
  approvalId: "approval-1",
};
function fixture() {
  const lifetime = new AbortController();
  const receiver = createProjectToolApprovalReceiver({
    binding,
    signal: lifetime.signal,
    assertActive() {},
  });
  const operation = receiver.operation;
  if (operation.mode !== "unary") throw new Error("Expected unary decision receiver");
  return {
    receiver,
    lifetime,
    reply: (value: unknown, context = operationContext()) =>
      operation.handle(value as JsonValue, context),
    read: (value: unknown, context = operationContext()) => {
      if (receiver.requestOperation.mode !== "unary") {
        throw new Error("Expected unary request reader");
      }
      return receiver.requestOperation.handle(value as JsonValue, context);
    },
  };
}
function eventValue(event: ToolExecutionDataEvent): Record<string, unknown> {
  return event as unknown as Record<string, unknown>;
}

it("project approval handles a decision arriving before its request stream acknowledgement", async () => {
  const f = fixture();
  let asked = 0;
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    publishDataEvent: async (event) => {
      assertEquals(
        await handleProjectToolApproval(event, {
          toolName: "project-transfer",
          toolCallId: "call-1",
          channel: {
            request: async (operation, value, options) => {
              const context = {
                ...operationContext(),
                ...(options?.signal ? { signal: options.signal } : {}),
              };
              if (operation === PROJECT_TOOL_APPROVAL_REQUEST) return await f.read(value, context);
              assertEquals(operation, PROJECT_TOOL_APPROVAL_DECISION);
              return await f.reply(value);
            },
          },
          gate: async (input) => {
            asked++;
            assertEquals(input, request);
            return { ...approved, checker: { type: "human", id: "private-checker" } };
          },
        }),
        true,
      );
    },
  });
  try {
    const decision = await call.gate(request);
    assertEquals(asked, 1);
    assertEquals(decision, approved);
    assertEquals("checker" in decision, false);
  } finally {
    call.close();
  }
});

it("project approval rejects wrong invocation/generation and stale replies without resolving its pending call", async () => {
  const f = fixture();
  const emitted = Promise.withResolvers<ToolExecutionDataEvent>();
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    publishDataEvent: (event) => {
      emitted.resolve(event);
    },
  });
  const waiting = call.gate(request);
  const event = eventValue(await emitted.promise);
  const reply = { approvalRequestId: event.approvalRequestId, decision: approved };
  try {
    for (const changed of [{ ...binding, generation: 2 }, { ...binding, invocationId: "other" }]) {
      assertThrows(() => f.reply(reply, { ...operationContext(), binding: changed }), TypeError);
    }
    assertThrows(() => f.reply({ ...reply, approvalRequestId: crypto.randomUUID() }), TypeError);
    await f.reply(reply);
    assertEquals(await waiting, approved);
    assertThrows(() => f.reply(reply), TypeError);
  } finally {
    call.close();
  }
});

it("project approval cancels a pending call when the source lifetime ends, even if the per-call signal stays live", async () => {
  const f = fixture();
  const emitted = Promise.withResolvers<ToolExecutionDataEvent>();
  const callSignal = new AbortController();
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    abortSignal: callSignal.signal,
    publishDataEvent: (event) => {
      emitted.resolve(event);
    },
  });
  const waiting = call.gate(request);
  const event = eventValue(await emitted.promise);
  f.lifetime.abort();
  await assertRejects(() => waiting);
  assertEquals(callSignal.signal.aborted, false);
  assertThrows(() => f.reply({ approvalRequestId: event.approvalRequestId, decision: approved }));
  call.close();
});

it("project approval refuses duplicate asks and conflicting decisions within one active tool call", async () => {
  const f = fixture();
  const emitted = Promise.withResolvers<ToolExecutionDataEvent>();
  const release = Promise.withResolvers<void>();
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    publishDataEvent: (event) => {
      emitted.resolve(event);
      return release.promise;
    },
  });
  const waiting = call.gate(request);
  const event = eventValue(await emitted.promise);
  try {
    await assertRejects(() => call.gate(request), TypeError);
    const value = { approvalRequestId: event.approvalRequestId, decision: approved };
    await f.reply(value);
    await f.reply(value);
    assertThrows(
      () => f.reply({ ...value, decision: { approved: false, outcome: "denied" } }),
      TypeError,
    );
    release.resolve();
    assertEquals(await waiting, approved);
  } finally {
    release.resolve();
    call.close();
  }
});

it("project approval sender refuses forged correlation, missing host channel and malformed decisions", async () => {
  const event = {
    type: "veryfront.tool-approval.request.v1",
    approvalRequestId: crypto.randomUUID(),
    toolName: "project-transfer",
    toolCallId: "call-1",
  } as unknown as ToolExecutionDataEvent;
  let asks = 0, replies = 0;
  const input = {
    toolName: "project-transfer",
    toolCallId: "call-1",
    channel: {
      request: (operation: string) => {
        if (operation === PROJECT_TOOL_APPROVAL_REQUEST) {
          return Promise.resolve({
            type: "veryfront.tool-approval.request.v1",
            approvalRequestId: String(eventValue(event).approvalRequestId),
            toolName: "project-transfer",
            toolCallId: "call-1",
            input: {},
            policy: {},
          });
        }
        replies++;
        return Promise.resolve({ ok: true });
      },
    },
    gate: () => {
      asks++;
      return Promise.resolve(approved);
    },
  };
  await assertRejects(() => handleProjectToolApproval(event, { ...input, toolName: "other" }));
  await assertRejects(() => handleProjectToolApproval(event, { ...input, toolCallId: "other" }));
  await assertRejects(() => handleProjectToolApproval(event, { ...input, gate: undefined }));
  assertEquals(asks, 0);
  assertEquals(replies, 0);
  await assertRejects(() =>
    handleProjectToolApproval(event, {
      ...input,
      gate: () => Promise.resolve({ approved: true, outcome: "denied" } as ToolApprovalDecision),
    })
  );
  assertEquals(replies, 0);
  assertEquals(
    await handleProjectToolApproval({ type: "ordinary" } as ToolExecutionDataEvent, input),
    false,
  );
});

it("project approval keeps large admitted arguments out of progress while delivering them intact to the host", async () => {
  const f = fixture();
  const document = "x".repeat(80 * 1024);
  const largeRequest = { ...request, input: { document } };
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    publishDataEvent: async (event) => {
      assertEquals(JSON.stringify(event).length < 1024, true);
      assertEquals("input" in event, false);
      await handleProjectToolApproval(event, {
        toolName: "project-transfer",
        toolCallId: "call-1",
        channel: {
          request: async (operation, value, options) => {
            const context = {
              ...operationContext(),
              ...(options?.signal ? { signal: options.signal } : {}),
            };
            return await (operation === PROJECT_TOOL_APPROVAL_REQUEST
              ? f.read(value, context)
              : f.reply(value, context));
          },
        },
        gate: (input) => {
          assertEquals(input.input, { document });
          return Promise.resolve(approved);
        },
      });
    },
  });
  try {
    assertEquals(await call.gate(largeRequest), approved);
  } finally {
    call.close();
  }
});

it("project approval observes an already aborted request-specific signal before publishing", async () => {
  const f = fixture();
  const signal = AbortSignal.abort();
  let published = 0;
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    publishDataEvent: () => {
      published++;
    },
  });
  const waiting = call.gate(request, signal);
  call.close();
  await assertRejects(() => waiting);
  assertEquals(published, 0);
});

it("project approval retires a pending nonce when only the request-specific signal aborts", async () => {
  const f = fixture();
  const emitted = Promise.withResolvers<ToolExecutionDataEvent>();
  const requestSignal = new AbortController();
  const callSignal = new AbortController();
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    abortSignal: callSignal.signal,
    publishDataEvent: (event) => {
      emitted.resolve(event);
    },
  });
  const waiting = call.gate(request, requestSignal.signal);
  const event = eventValue(await emitted.promise);
  try {
    requestSignal.abort();
    assertThrows(() => f.reply({ approvalRequestId: event.approvalRequestId, decision: approved }));
    assertEquals(callSignal.signal.aborted, false);
    assertEquals(f.lifetime.signal.aborted, false);
  } finally {
    call.close();
    await assertRejects(() => waiting);
  }
});

it("request cancellation also stops the host gate while its progress acknowledgement is pending", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const requestSignal = new AbortController();
  let decisions = 0;
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    publishDataEvent: async (event) => {
      await handleProjectToolApproval(event, {
        toolName: "project-transfer",
        toolCallId: "call-1",
        signal: f.lifetime.signal,
        channel: {
          request: async (operation, value, options) => {
            const context = {
              ...operationContext(),
              signal: options?.signal ?? operationContext().signal,
            };
            if (operation === PROJECT_TOOL_APPROVAL_REQUEST) return await f.read(value, context);
            decisions++;
            return await f.reply(value, context);
          },
        },
        gate: (_request, signal) =>
          new Promise((_resolve, reject) => {
            const abort = () => {
              stopped.resolve();
              reject(new Error("Host gate cancelled"));
            };
            signal!.addEventListener("abort", abort, { once: true });
            if (signal!.aborted) abort();
            entered.resolve();
          }),
      });
    },
  });
  const waiting = call.gate(request, requestSignal.signal);
  try {
    await entered.promise;
    requestSignal.abort();
    const deadline = AbortSignal.timeout(1000);
    await new Promise<void>((resolve, reject) => {
      const timeout = () => reject(new Error("Request cancellation did not stop the host gate"));
      deadline.addEventListener("abort", timeout, { once: true });
      void stopped.promise.then(() => {
        deadline.removeEventListener("abort", timeout);
        resolve();
      });
    });
    assertEquals(decisions, 0);
    assertEquals(f.lifetime.signal.aborted, false);
  } finally {
    f.lifetime.abort();
    call.close();
    await assertRejects(() => waiting);
  }
});

it("project approval delivers the tool's approval summary to the host gate", async () => {
  const f = fixture();
  const summary = "Transfer {amount} to {recipient}";
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    publishDataEvent: async (event) => {
      await handleProjectToolApproval(event, {
        toolName: "project-transfer",
        toolCallId: "call-1",
        channel: {
          request: async (operation, value, options) => {
            const context = {
              ...operationContext(),
              ...(options?.signal ? { signal: options.signal } : {}),
            };
            return await (operation === PROJECT_TOOL_APPROVAL_REQUEST
              ? f.read(value, context)
              : f.reply(value, context));
          },
        },
        gate: (input) => {
          assertEquals(input.policy, { summary });
          return Promise.resolve(approved);
        },
      });
    },
  });
  try {
    assertEquals(await call.gate({ ...request, policy: { summary } }), approved);
  } finally {
    call.close();
  }
});

it("project approval delivers the tool's title and argument titles to the host gate", async () => {
  const f = fixture();
  const notices: unknown[] = [];
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    publishDataEvent: async (event) => {
      notices.push(event);
      await handleProjectToolApproval(event, {
        toolName: "project-transfer",
        toolCallId: "call-1",
        channel: {
          request: async (operation, value, options) => {
            const context = {
              ...operationContext(),
              ...(options?.signal ? { signal: options.signal } : {}),
            };
            return await (operation === PROJECT_TOOL_APPROVAL_REQUEST
              ? f.read(value, context)
              : f.reply(value, context));
          },
        },
        gate: (input) => {
          assertEquals(input.toolTitle, "Transfer funds");
          assertEquals(input.argumentTitles, { amount: "Amount" });
          assertEquals(input.sensitiveArguments, ["amount"]);
          return Promise.resolve(approved);
        },
      });
    },
  });
  try {
    assertEquals(
      await call.gate({
        ...request,
        toolTitle: "Transfer funds",
        argumentTitles: { amount: "Amount" },
        sensitiveArguments: ["amount"],
      }),
      approved,
    );
  } finally {
    call.close();
  }
  // The progress frame stays small: the titles travel with the arguments, through the nonce.
  assertEquals(JSON.stringify(notices).includes("Transfer funds"), false);
  assertEquals(JSON.stringify(notices).includes("sensitiveArguments"), false);
});

it("project approval asks again when a wrapper's inner gate names other approvers", async () => {
  const A = "3f2c8a4e-1b7d-4c0e-9a6f-2d5e8b1c7a90";
  const B = "8d1e6b2a-5c3f-4a7d-b0e9-6f4c2a1d8e53";
  const f = fixture();
  const asked: unknown[] = [];
  const context = {
    toolCallId: "call-1",
    publishDataEvent: async (event: ToolExecutionDataEvent) => {
      assertEquals(
        await handleProjectToolApproval(event, {
          toolName: "project-transfer",
          toolCallId: "call-1",
          channel: {
            request: async (operation, value, options) => {
              const context = {
                ...operationContext(),
                ...(options?.signal ? { signal: options.signal } : {}),
              };
              if (operation === PROJECT_TOOL_APPROVAL_REQUEST) return await f.read(value, context);
              return await f.reply(value);
            },
          },
          gate: (input) => {
            asked.push(input.policy.approvers);
            return Promise.resolve(approved);
          },
        }),
        true,
      );
    },
  };
  const call = f.receiver.forCall("project-transfer", context);
  const executed: unknown[] = [];
  const amountSchema = defineSchema((v) => v.object({ amount: v.number() }))();
  const inner = tool({
    description: "Move money",
    approval: { approvers: [user(B)] },
    inputSchema: amountSchema,
    execute: (input) => {
      executed.push(input);
      return { ok: true };
    },
  });
  const { transfer } = createToolsFromHostDefinitions({
    transfer: {
      description: "Move money",
      inputSchema: amountSchema,
      approval: { approvers: [user(A)] },
      execute(this: unknown, input: unknown, context?: ToolExecutionContext) {
        return inner.execute.call(this, input as { amount: number }, context);
      },
    },
  });
  try {
    const result = await transfer!.execute({ amount: 5 }, {
      ...context,
      requestToolApproval: call.gate,
    });
    assertEquals(result, { ok: true });
    assertEquals(asked, [[user(A)], [user(B)]]);
    assertEquals(executed, [{ amount: 5 }]);
  } finally {
    call.close();
  }
  await assertRejects(() => call.gate(request), TypeError, "has ended");
});

it("project approval asks the host gate with the host call's stream, so the host announces the request", async () => {
  const f = fixture();
  const hostEvents: ToolExecutionDataEvent[] = [];
  const hostPublisher = (event: ToolExecutionDataEvent) => {
    hostEvents.push(event);
  };
  const call = f.receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    publishDataEvent: async (event) => {
      await handleProjectToolApproval(event, {
        toolName: "project-transfer",
        toolCallId: "call-1",
        publishDataEvent: hostPublisher,
        channel: {
          request: async (operation, value, options) => {
            const context = {
              ...operationContext(),
              ...(options?.signal ? { signal: options.signal } : {}),
            };
            if (operation === PROJECT_TOOL_APPROVAL_REQUEST) return await f.read(value, context);
            return await f.reply(value);
          },
        },
        gate: async (input) => {
          assertEquals(input.publishDataEvent, hostPublisher);
          await input.publishDataEvent?.({ type: "host-announced" });
          return approved;
        },
      });
    },
  });
  try {
    assertEquals(await call.gate(request), approved);
    assertEquals(hostEvents, [{ type: "host-announced" }]);
  } finally {
    call.close();
  }
});
