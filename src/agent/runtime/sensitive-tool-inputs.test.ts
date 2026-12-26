import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { role, tool, type ToolApprovalRequest } from "#veryfront/tool";
import { MASKED_ARGUMENT } from "#veryfront/tool/sensitive-arguments.ts";
import { createEphemeralAgentWithRuntimeOptions } from "../factory.ts";
import type { AgentConfig } from "../types.ts";
import { scriptedModel, type ScriptedTurnScript } from "./model-runtime.test-helpers.ts";
import type { RuntimeStreamPart } from "./runtime-tool-types.ts";
import type { RuntimeAgentRunInvocation } from "./agent-invocation-contract.ts";

const IBAN = "DE89370400440532013000";
const ARGS = { amount: 10, iban: IBAN };
const CALL_ID = "call-pay-1";
const MASKED_ARGS = { amount: 10, iban: MASKED_ARGUMENT };

function finish(
  finishReason: string,
  providerMetadata?: Record<string, unknown>,
): RuntimeStreamPart {
  return {
    type: "finish",
    finishReason,
    totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    ...(providerMetadata ? { providerMetadata } : {}),
  };
}

function streamedCall(
  text: string,
  options: { input?: unknown; providerMetadata?: Record<string, unknown> } = {},
): ScriptedTurnScript {
  const parts: RuntimeStreamPart[] = [{ type: "tool-input-start", id: CALL_ID, toolName: "pay" }];
  for (let index = 0; index < text.length; index += 5) {
    parts.push({ type: "tool-input-delta", id: CALL_ID, delta: text.slice(index, index + 5) });
  }
  parts.push({ type: "tool-input-end", id: CALL_ID });
  if (options.input !== undefined) {
    parts.push({
      type: "tool-call",
      toolCallId: CALL_ID,
      toolName: "pay",
      input: options.input,
    });
  }
  parts.push(finish("tool-calls", options.providerMetadata));
  return { parts };
}

function payer(
  model: ReturnType<typeof scriptedModel>,
  options: {
    execute?: (input: unknown) => unknown;
    approval?: boolean;
    resumeToolCall?: RuntimeAgentRunInvocation["resumeToolCall"];
    onToolResult?: AgentConfig["onToolResult"];
  } = {},
) {
  const executions: unknown[] = [];
  const assistant = createEphemeralAgentWithRuntimeOptions({
    id: "sensitive-tool-inputs",
    system: "Pay what the user asks.",
    tools: {
      pay: tool({
        id: "pay",
        description: "Pay someone",
        sensitiveArguments: ["iban"],
        ...(options.approval ? { approval: { approvers: [role("admin")] } } : {}),
        inputSchema: defineSchema((v) => v.object({ amount: v.number(), iban: v.string() }))(),
        execute: (input) => {
          executions.push(input);
          return options.execute ? options.execute(input) : { ok: true };
        },
      }),
    },
    ...(options.onToolResult ? { onToolResult: options.onToolResult } : {}),
    resolveModelTransport: () => Promise.resolve({ model }),
  }, options.resumeToolCall ? { resumeToolCall: options.resumeToolCall } : {});
  return { assistant, executions };
}

/** The deltas the client collected for the call, joined as a client joins them. */
function clientInputText(body: string): string {
  let text = "";
  for (const line of body.split("\n")) {
    if (!line.startsWith("data: {")) continue;
    const event = JSON.parse(line.slice(6));
    if (event.type === "tool-input-delta") text += event.inputTextDelta;
  }
  return text;
}

describe("sensitive tool inputs", () => {
  it("runs a streamed call on its exact arguments and shows the mask everywhere else", async () => {
    const text = JSON.stringify(ARGS);
    const model = scriptedModel([
      streamedCall(text, {
        input: ARGS,
        providerMetadata: {
          anthropic: {
            rawAssistantMessages: [[{ type: "tool_use", id: CALL_ID, name: "pay", input: ARGS }]],
          },
          openai: {
            output: [{ type: "function_call", call_id: CALL_ID, name: "pay", arguments: text }],
          },
          google: { parts: [{ functionCall: { name: "pay", args: ARGS } }] },
        },
      }),
      { text: "paid" },
    ], { only: "stream" });
    const seen: unknown[] = [];
    const { assistant, executions } = payer(model, {
      onToolResult: (request) => {
        seen.push(request.input);
      },
    });

    const messages: unknown[] = [];
    const body = await (await assistant.stream({
      input: "pay",
      onToolCall: (call) => {
        messages.push(call.args);
      },
      onFinish: (response) => {
        messages.push(response);
      },
    })).toDataStreamResponse().text();

    assertEquals(executions, [ARGS]);
    assertEquals(body.includes(IBAN), false);
    assertEquals(JSON.parse(clientInputText(body)), MASKED_ARGS);
    assertEquals(seen, [MASKED_ARGS]);
    assertEquals(JSON.stringify(messages).includes(IBAN), false);
    const next = JSON.stringify(model.calls[1]?.prompt);
    assertEquals(next.includes(IBAN), false);
    assertStringIncludes(next, MASKED_ARGUMENT);
  });

  it("keeps the exact arguments when only the streamed text carries them", async () => {
    const model = scriptedModel([streamedCall(JSON.stringify(ARGS)), { text: "paid" }], {
      only: "stream",
    });
    const { assistant, executions } = payer(model);
    const body = await (await assistant.stream({ input: "pay" })).toDataStreamResponse().text();
    assertEquals(executions, [ARGS]);
    assertEquals(body.includes(IBAN), false);
  });

  it("never passes on argument text that was cut off or cannot be read", async () => {
    const cut = `{"amount":10,"iban":"${IBAN}`;
    for (const input of [undefined, cut]) {
      const model = scriptedModel([streamedCall(cut, { input }), { text: "sorry" }], {
        only: "stream",
        repeatLastTurn: true,
      });
      const { assistant, executions } = payer(model);
      const body = await (await assistant.stream({ input: "pay" })).toDataStreamResponse().text();
      assertEquals(executions, []);
      assertEquals(body.includes(IBAN.slice(0, 8)), false);
      assertEquals(JSON.stringify(model.calls).includes(IBAN.slice(0, 8)), false);
    }
  });

  it("masks a generated call, its response and its provider history", async () => {
    const model = scriptedModel([
      {
        toolCalls: [{ id: CALL_ID, name: "pay", input: ARGS }],
        providerMetadata: {
          anthropic: {
            rawAssistantMessages: [[{ type: "tool_use", id: CALL_ID, name: "pay", input: ARGS }]],
          },
        },
      },
      { text: "paid" },
    ], { only: "generate" });
    const { assistant, executions } = payer(model);
    const response = await assistant.generate({ input: "pay" });
    assertEquals(executions, [ARGS]);
    assertEquals(response.toolCalls?.[0]?.args, MASKED_ARGS);
    assertEquals(JSON.stringify(response).includes(IBAN), false);
    assertEquals(JSON.stringify(model.calls[1]?.prompt).includes(IBAN), false);
  });

  it("asks for approval with the exact call and names what only approvers read", async () => {
    const asked: ToolApprovalRequest[] = [];
    const model = scriptedModel([streamedCall(JSON.stringify(ARGS), { input: ARGS }), {
      text: "paid",
    }], { only: "stream" });
    const { assistant, executions } = payer(model, { approval: true });
    const body = await (await assistant.stream({
      input: "pay",
      context: {
        requestToolApproval: (request: ToolApprovalRequest) => {
          asked.push(request);
          return Promise.resolve({ approved: true, outcome: "approved" });
        },
      },
    })).toDataStreamResponse().text();
    assertEquals(asked[0]?.input, ARGS);
    assertEquals(asked[0]?.sensitiveArguments, ["iban"]);
    assertEquals(executions, [ARGS]);
    assertEquals(body.includes(IBAN), false);
  });

  it("removes a sensitive value from the error a tool fails with", async () => {
    const model = scriptedModel([
      streamedCall(JSON.stringify(ARGS), { input: ARGS }),
      { text: "failed" },
    ], { only: "stream" });
    const { assistant } = payer(model, {
      execute: () => {
        throw new Error(`No account ${IBAN} at this bank`);
      },
    });
    const body = await (await assistant.stream({ input: "pay" })).toDataStreamResponse().text();
    assertStringIncludes(body, `No account ${MASKED_ARGUMENT} at this bank`);
    assertEquals(body.includes(IBAN), false);
    assertEquals(JSON.stringify(model.calls).includes(IBAN), false);
  });

  it("refuses a call whose sensitive value is only the placeholder", async () => {
    const model = scriptedModel([
      streamedCall(JSON.stringify(MASKED_ARGS), { input: MASKED_ARGS }),
      { text: "which account?" },
    ], { only: "stream" });
    const { assistant, executions } = payer(model);
    const body = await (await assistant.stream({ input: "again" })).toDataStreamResponse().text();
    assertEquals(executions, []);
    assertStringIncludes(body, "Ask for the value again");
  });

  it("resumes a parked call on its exact arguments and joins the masked turn it came from", async () => {
    const model = scriptedModel([{ text: "paid" }], { only: "stream" });
    const { assistant, executions } = payer(model, {
      resumeToolCall: { id: CALL_ID, name: "pay", input: ARGS },
    });
    const body = await (await assistant.stream({
      messages: [
        { id: "u1", role: "user", parts: [{ type: "text", text: "pay" }] },
        {
          id: "a1",
          role: "assistant",
          parts: [{ type: "tool-pay", toolCallId: CALL_ID, toolName: "pay", args: MASKED_ARGS }],
        },
      ],
    })).toDataStreamResponse().text();
    assertEquals(executions, [ARGS]);
    assertEquals(body.includes(IBAN), false);
    const prompt = JSON.stringify(model.calls[0]?.prompt);
    assertEquals(prompt.includes(IBAN), false);
    assertEquals(prompt.split('"tool-call"').length - 1, 1);
  });

  it("leaves tools without the option exactly as they were", async () => {
    const seen: unknown[] = [];
    const text = '{"query":"open"}';
    const model = scriptedModel([
      {
        parts: [
          { type: "tool-input-start", id: "c", toolName: "lookup" },
          { type: "tool-input-delta", id: "c", delta: text },
          { type: "tool-input-end", id: "c" },
          { type: "tool-call", toolCallId: "c", toolName: "lookup", input: { query: "open" } },
          finish("tool-calls"),
        ],
      },
      { text: "done" },
    ], { only: "stream" });
    const assistant = createEphemeralAgentWithRuntimeOptions({
      id: "plain-tool",
      system: "Look up.",
      tools: {
        lookup: tool({
          id: "lookup",
          description: "Look up",
          inputSchema: defineSchema((v) => v.object({ query: v.string() }))(),
          execute: (input) => {
            seen.push(input);
            return {};
          },
        }),
      },
      resolveModelTransport: () => Promise.resolve({ model }),
    }, {});
    const body = await (await assistant.stream({ input: "go" })).toDataStreamResponse().text();
    assertEquals(seen, [{ query: "open" }]);
    assertEquals(clientInputText(body), text);
  });
});
