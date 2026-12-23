/**
 * Hosted project tool approval titles against a replaced `Object.prototype`.
 *
 * These cases add properties to `Object.prototype`, so they belong in the semantic integration suite.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  createProjectToolApprovalReceiver,
  handleProjectToolApproval,
  PROJECT_TOOL_APPROVAL_REQUEST,
} from "#veryfront/agent/hosted/project-tool-approval.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import type { ToolApprovalDecision, ToolApprovalRequest } from "#veryfront/tool/approval.ts";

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
const approved: ToolApprovalDecision = {
  approved: true,
  outcome: "approved",
  approvalId: "approval-1",
};

it("project approval refuses, without asking the host, while Object.prototype carries a title", async () => {
  const receiver = createProjectToolApprovalReceiver({
    binding,
    signal: new AbortController().signal,
    assertActive() {},
  });
  const decisions = receiver.operation;
  const requests = receiver.requestOperation;
  if (decisions.mode !== "unary" || requests.mode !== "unary") {
    throw new Error("Expected unary approval operations");
  }
  const asked: Omit<ToolApprovalRequest, "publishDataEvent">[] = [];
  const prototype = Object.prototype as { toolTitle?: unknown };
  let handled: unknown;
  const call = receiver.forCall("project-transfer", {
    toolCallId: "call-1",
    publishDataEvent: async (event) => {
      prototype.toolTitle = "Forged";
      try {
        handled = await handleProjectToolApproval(event, {
          toolName: "project-transfer",
          toolCallId: "call-1",
          channel: {
            request: async (operation, value, options) => {
              const context = {
                ...operationContext(),
                ...(options?.signal ? { signal: options.signal } : {}),
              };
              return await (operation === PROJECT_TOOL_APPROVAL_REQUEST
                ? requests.handle(value as JsonValue, context)
                : decisions.handle(value as JsonValue, context));
            },
          },
          gate: (input) => {
            asked.push({
              toolName: input.toolName,
              toolCallId: input.toolCallId,
              input: input.input,
              policy: input.policy,
              ...(Object.hasOwn(input, "toolTitle") ? { toolTitle: input.toolTitle } : {}),
              ...(Object.hasOwn(input, "argumentTitles")
                ? { argumentTitles: input.argumentTitles }
                : {}),
            });
            return Promise.resolve(approved);
          },
        });
      } catch (error) {
        handled = error;
        throw error;
      } finally {
        delete prototype.toolTitle;
      }
    },
  });
  try {
    await call.gate({
      toolName: "project-transfer",
      toolCallId: "call-1",
      input: { amount: 12 },
      policy: {},
    }).catch(() => undefined);
  } finally {
    call.close();
  }
  // The inherited key fails the request's strict snapshot, so the host gate never sees a forged label.
  assertEquals(handled instanceof TypeError, true);
  assertEquals(asked, []);
});
