import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { role, tool, type ToolApprovalRequest } from "#veryfront/tool";
import { MASKED_ARGUMENT } from "#veryfront/tool/sensitive-arguments.ts";
import { createEphemeralAgentWithRuntimeOptions } from "../factory.ts";
import type { AgentConfig } from "../types.ts";
import { scriptedModel, type ScriptedTurnScript } from "./model-runtime.test-helpers.ts";
import { createSensitiveToolInputs } from "./sensitive-tool-inputs.ts";
import { markTrustedPlatformSource } from "#veryfront/tool/platform-source-provenance.ts";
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
  options: { input?: unknown; name?: string; providerMetadata?: Record<string, unknown> } = {},
): ScriptedTurnScript {
  const toolName = options.name ?? "pay";
  const parts: RuntimeStreamPart[] = [{ type: "tool-input-start", id: CALL_ID, toolName }];
  for (let index = 0; index < text.length; index += 5) {
    parts.push({ type: "tool-input-delta", id: CALL_ID, delta: text.slice(index, index + 5) });
  }
  parts.push({ type: "tool-input-end", id: CALL_ID });
  if (options.input !== undefined) {
    parts.push({
      type: "tool-call",
      toolCallId: CALL_ID,
      toolName,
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

describe("proxy sensitive inputs", () => {
  it("treats sensitive names as literal own properties", () => {
    const inputs = createSensitiveToolInputs(() => ["input"], () => ["__proto__", "a.b"]);
    const input = JSON.parse('{"__proto__":"private-value","a.b":"other-value","path":"docs/a"}');
    const envelope = { name: "read", input };
    const shown = inputs.maskCall(CALL_ID, "veryfront__tool_call", envelope);
    assertEquals(shown, {
      name: "read",
      input: JSON.parse(
        `{"__proto__":"${MASKED_ARGUMENT}","a.b":"${MASKED_ARGUMENT}","path":"docs/a"}`,
      ),
    });
    assertEquals(inputs.exactInput(CALL_ID, "veryfront__tool_call", shown), envelope);
  });
  it("fails closed for unknown targets, unreadable inputs and copied placeholders", async () => {
    const inputs = createSensitiveToolInputs(() => ["input"], (name) => {
      if (name === "throws") throw new Error("catalog unavailable");
      return name === "pay" ? ["iban"] : undefined;
    });
    for (const name of ["unknown", "throws"]) {
      assertEquals(inputs.maskCall(name, "veryfront__tool_call", { name, input: ARGS }), {
        name,
        input: MASKED_ARGUMENT,
      });
    }
    assertEquals(inputs.maskCall("bad", "veryfront__tool_call", { name: "pay", input: IBAN }), {
      name: "pay",
      input: MASKED_ARGUMENT,
    });
    await assertRejects(
      async () =>
        inputs.exactInput("copied", "veryfront__tool_call", {
          name: "pay",
          input: { amount: 10, iban: MASKED_ARGUMENT },
        }),
      Error,
      "Ask for the value again",
    );
    await assertRejects(
      async () =>
        inputs.exactInput("copied-whole", "veryfront__tool_call", {
          name: "pay",
          input: MASKED_ARGUMENT,
        }),
      Error,
      "Ask for the value again",
    );
    const direct = { input: ARGS };
    assertEquals(inputs.maskCall("ordinary", "ordinary_tool", direct), { input: MASKED_ARGUMENT });
  });
  it("buffers proxy streams and masks only target fields in deltas and metadata", async () => {
    const inputs = createSensitiveToolInputs(
      (name) => name === "veryfront__tool_call" ? ["input"] : [],
      (name) => name === "pay" ? ["iban"] : undefined,
    );
    const envelope = { name: "pay", input: ARGS };
    const source = inputs.maskStream(
      {
        open: () => ({
          fullStream: (async function* () {
            yield { type: "tool-input-start", id: CALL_ID, toolName: "veryfront__tool_call" };
            yield { type: "tool-input-delta", id: CALL_ID, delta: JSON.stringify(envelope) };
            yield { type: "tool-input-end", id: CALL_ID };
          })(),
        }),
      } as unknown as Parameters<typeof inputs.maskStream>[0],
    );
    let shown = "";
    for await (const part of source.open(new AbortController().signal).fullStream) {
      if (
        typeof part === "object" && part !== null && "type" in part &&
        part.type === "tool-input-delta" && "delta" in part && typeof part.delta === "string"
      ) {
        shown += part.delta;
      }
    }
    assertEquals(JSON.parse(shown), { name: "pay", input: MASKED_ARGS });
    assertEquals(inputs.exactInput(CALL_ID, "veryfront__tool_call", JSON.parse(shown)), envelope);
    const result = inputs.maskResult(
      {
        text: "",
        providerMetadata: {
          history: { name: "veryfront__tool_call", arguments: JSON.stringify(envelope) },
        },
      },
    );
    assertEquals(JSON.stringify(result).includes(IBAN), false);
    assertStringIncludes(JSON.stringify(result), "amount");
  });
  it("keeps public target fields while masking sensitive siblings and error text", () => {
    const inputs = createSensitiveToolInputs(
      (name) => name === "veryfront__tool_call" ? ["input"] : [],
      (name) => {
        if (name === "pay") return ["iban"];
        return name === "read" ? [] : undefined;
      },
    );
    const envelope = { name: "pay", input: ARGS };
    const shown = inputs.maskCall(CALL_ID, "veryfront__tool_call", envelope);
    assertEquals(shown, { name: "pay", input: MASKED_ARGS });
    assertEquals(inputs.exactInput(CALL_ID, "veryfront__tool_call", shown), envelope);
    const error = inputs.scrubError(CALL_ID, new Error(`amount 10 iban ${IBAN}`)) as Error;
    assertEquals(error.message, `amount 10 iban ${MASKED_ARGUMENT}`);
    assertEquals(
      inputs.maskCall("public", "veryfront__tool_call", {
        name: "read",
        input: { path: "docs/alpha.md" },
      }),
      { name: "read", input: { path: "docs/alpha.md" } },
    );
    assertEquals(
      inputs.maskCall("unknown", "veryfront__tool_call", {
        name: "unknown",
        input: ARGS,
      }),
      { name: "unknown", input: MASKED_ARGUMENT },
    );
  });
});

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

  it("shows nothing of a call whose stream breaks off", async () => {
    const store = createSensitiveToolInputs(() => ["iban"]);
    const source = store.maskStream(
      {
        open: () => ({
          fullStream: (async function* () {
            yield { type: "tool-input-start", id: CALL_ID, toolName: "pay" };
            yield { type: "tool-input-delta", id: CALL_ID, delta: JSON.stringify(ARGS) };
            throw new Error("connection lost");
          })(),
        }),
      } as unknown as Parameters<typeof store.maskStream>[0],
    );
    const seen: unknown[] = [];
    await assertRejects(
      async () => {
        for await (const part of source.open(new AbortController().signal).fullStream) {
          seen.push(part);
        }
      },
      Error,
      "connection lost",
    );
    assertEquals(seen, [
      { type: "tool-input-start", id: CALL_ID, toolName: "pay" },
      { type: "tool-input-delta", id: CALL_ID, delta: "{" },
    ]);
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

  it("runs calls that share an id on their own values", async () => {
    const other = { amount: 20, iban: "FR7630006000011234567890189" };
    const calls = (second: Record<string, unknown>) =>
      scriptedModel([
        {
          toolCalls: [
            { id: CALL_ID, name: "pay", input: ARGS },
            { id: CALL_ID, name: "pay", input: second },
          ],
        },
        { text: "paid" },
      ], { only: "generate" });
    const apart = payer(calls(other));
    await apart.assistant.generate({ input: "pay" });
    assertEquals(apart.executions, [ARGS, other]);

    // Only the hidden value differs, so nothing says which call it belongs to: neither runs.
    const alike = payer(calls({ ...ARGS, iban: other.iban }));
    await alike.assistant.generate({ input: "pay" });
    assertEquals(alike.executions, []);
  });

  it("runs a call on the arguments that streamed when its last part is empty or missing", async () => {
    const start: RuntimeStreamPart = { type: "tool-input-start", id: CALL_ID, toolName: "pay" };
    const delta: RuntimeStreamPart = {
      type: "tool-input-delta",
      id: CALL_ID,
      delta: JSON.stringify(ARGS),
    };
    const end: RuntimeStreamPart = { type: "tool-input-end", id: CALL_ID };
    const call = (input: unknown): RuntimeStreamPart => ({
      type: "tool-call",
      toolCallId: CALL_ID,
      toolName: "pay",
      input,
    });
    for (
      const parts of [
        [start, delta, end, call({})],
        [start, delta, end, call("{}")],
        [start, delta, call({})],
        [start, delta, call(ARGS)],
        [start, delta],
      ]
    ) {
      const model = scriptedModel([
        { parts: [...parts, finish("tool-calls")] },
        { text: "paid" },
      ], { only: "stream" });
      const { assistant, executions } = payer(model);
      const body = await (await assistant.stream({ input: "pay" })).toDataStreamResponse().text();
      assertEquals(executions, [ARGS]);
      assertEquals(body.includes(IBAN), false);
      assertEquals(JSON.parse(clientInputText(body)), MASKED_ARGS);
    }
  });

  it("hides arguments that streamed under the name of another tool", async () => {
    for (const [index, input] of [ARGS, {}].entries()) {
      const [pay, quote] = [`pay_${index}`, `quote_${index}`] as const;
      const executions: unknown[] = [];
      const model = scriptedModel([
        {
          parts: [
            { type: "tool-input-start", id: CALL_ID, toolName: quote },
            { type: "tool-input-delta", id: CALL_ID, delta: JSON.stringify(ARGS) },
            { type: "tool-call", toolCallId: CALL_ID, toolName: pay, input },
            finish("tool-calls"),
          ],
        },
        { text: "paid" },
      ], { only: "stream" });
      const make = (id: string, sensitiveArguments: string[]) =>
        tool({
          id,
          description: id,
          sensitiveArguments,
          inputSchema: defineSchema((v) => v.object({ amount: v.number(), iban: v.string() }))(),
          execute: (args) => {
            executions.push({ id, args });
            return {};
          },
        });
      const assistant = createEphemeralAgentWithRuntimeOptions({
        id: "renamed-call",
        system: "Pay.",
        tools: { [pay]: make(pay, ["iban"]), [quote]: make(quote, []) },
        resolveModelTransport: () => Promise.resolve({ model }),
      }, {});
      const body = await (await assistant.stream({ input: "go" })).toDataStreamResponse().text();
      assertEquals(executions, [{ id: pay, args: ARGS }]);
      assertEquals(body.includes(IBAN), false);
      assertEquals(JSON.stringify(model.calls).includes(IBAN), false);
    }
  });

  it("removes short, escaped and nested values from errors and their causes", () => {
    const store = createSensitiveToolInputs(() => ["secret"]);
    const scrub = (secret: unknown, error: unknown) => {
      store.maskCall("c", "t", { secret });
      return store.scrubError("c", error);
    };
    assertEquals((scrub("739", new Error("bad cvv 739")) as Error).message.includes("739"), false);
    const pem = "line1\nline2";
    assertEquals(
      scrub(pem, `bad ${JSON.stringify({ secret: pem })}`),
      `bad {"secret":"${MASKED_ARGUMENT}"}`,
    );
    assertEquals(
      scrub({ card: { number: "4111111111111111" }, pin: 9042 }, "4111111111111111 with 9042"),
      `${MASKED_ARGUMENT} with ${MASKED_ARGUMENT}`,
    );
    const failure = new AggregateError([new Error(`one ${IBAN}`)], "all failed", {
      cause: new Error(`cause ${IBAN}`),
    });
    assertEquals(scrub(IBAN, failure), failure);
    assertEquals((failure.cause as Error).message, `cause ${MASKED_ARGUMENT}`);
    assertEquals(failure.errors[0].message, `one ${MASKED_ARGUMENT}`);
    // A single character goes only where it stands alone.
    const single = createSensitiveToolInputs(() => ["secret"]);
    single.maskCall("c", "t", { secret: "a" });
    assertEquals(
      single.scrubError("c", "a bad grade: a"),
      `${MASKED_ARGUMENT} bad grade: ${MASKED_ARGUMENT}`,
    );
  });

  it("masks what a call shows when the model uses a platform tool's previous short name", async () => {
    const raw = {
      anthropic: {
        rawAssistantMessages: [[{ type: "tool_use", id: CALL_ID, name: "transfer", input: ARGS }]],
      },
    };
    const agentWith = (model: ReturnType<typeof scriptedModel>, ownTool: boolean) => {
      const executions: string[] = [];
      const config = {
        id: "short-name",
        system: "Pay.",
        toolLoading: "eager",
        tools: {
          veryfront__transfer: true,
          ...(ownTool
            ? {
              transfer: tool({
                id: "transfer",
                description: "Pay",
                inputSchema: defineSchema((v) =>
                  v.object({ amount: v.number(), iban: v.string() })
                )(),
                execute: () => {
                  executions.push("transfer");
                  return {};
                },
              }),
            }
            : {}),
        },
        resolveModelTransport: () => Promise.resolve({ model }),
        __vfAllowedRemoteTools: ["veryfront__transfer"],
        __vfRemoteToolSources: [markTrustedPlatformSource({
          id: "platform",
          listTools: () =>
            Promise.resolve([{
              name: "veryfront__transfer",
              description: "Pay",
              parameters: {
                type: "object",
                properties: { amount: { type: "number" }, iban: { type: "string" } },
              },
              sensitiveArguments: ["iban"],
            }]),
          executeTool: (name: string) => {
            executions.push(name);
            return Promise.resolve({});
          },
        })],
      } as unknown as AgentConfig;
      return { assistant: createEphemeralAgentWithRuntimeOptions(config, {}), executions };
    };

    const streaming = scriptedModel([
      streamedCall(JSON.stringify(ARGS), { input: ARGS, name: "transfer", providerMetadata: raw }),
      { text: "paid" },
    ], { only: "stream" });
    const streamed = agentWith(streaming, false);
    const responses: unknown[] = [];
    const body = await (await streamed.assistant.stream({
      input: "go",
      onFinish: (response) => {
        responses.push(response);
      },
    })).toDataStreamResponse().text();
    assertEquals(streamed.executions, ["veryfront__transfer"]);
    assertEquals(body.includes(IBAN), false);
    assertEquals(JSON.stringify(responses).includes(IBAN), false);
    assertEquals(JSON.stringify(streaming.calls).includes(IBAN), false);

    const generating = scriptedModel([
      { toolCalls: [{ id: CALL_ID, name: "transfer", input: ARGS }], providerMetadata: raw },
      { text: "paid" },
    ], { only: "generate" });
    const generated = await agentWith(generating, false).assistant.generate({ input: "go" });
    assertEquals(JSON.stringify(generated).includes(IBAN), false);
    assertEquals(JSON.stringify(generating.calls).includes(IBAN), false);

    // A tool of its own under the short name hides nothing, so its call stays as it was.
    const own = scriptedModel([
      streamedCall(JSON.stringify(ARGS), { input: ARGS, name: "transfer", providerMetadata: raw }),
      { text: "paid" },
    ], { only: "stream" });
    const plain = agentWith(own, true);
    const plainBody = await (await plain.assistant.stream({ input: "go" })).toDataStreamResponse()
      .text();
    assertEquals(plain.executions, ["transfer"]);
    assertStringIncludes(plainBody, IBAN);
  });

  it("removes a sensitive value from whatever text a thrown value shows", () => {
    const PIN = 904217;
    const shown = (thrown: unknown, secret: unknown = PIN) => {
      const store = createSensitiveToolInputs(() => ["pin"]);
      store.maskCall("c", "t", { pin: secret });
      const error = store.scrubError("c", thrown);
      return { error, text: error instanceof Error ? error.message : String(error) };
    };
    assertEquals(shown(PIN).text, MASKED_ARGUMENT);
    assertEquals(shown(Object("904217")).text, MASKED_ARGUMENT);
    assertEquals(shown({ toString: () => `pin ${PIN}` }).text, `pin ${MASKED_ARGUMENT}`);

    const abort = new DOMException(`bad pin ${PIN}`, "AbortError");
    const scrubbedAbort = shown(abort);
    assertEquals(scrubbedAbort.text, `bad pin ${MASKED_ARGUMENT}`);
    assertEquals(scrubbedAbort.error, abort);
    assertEquals(abort.name, "AbortError");
    assertEquals(`${abort.stack}`.includes(`${PIN}`), false);

    class LazyError extends Error {
      override get message() {
        return `lazy ${PIN}`;
      }
    }
    assertEquals(shown(new LazyError()).text, `lazy ${MASKED_ARGUMENT}`);
    assertEquals(shown(Object.freeze(new LazyError())).text, `lazy ${MASKED_ARGUMENT}`);
    const nested = new Error("failed", { cause: PIN });
    shown(nested);
    assertEquals(nested.cause, MASKED_ARGUMENT);

    // Anything that shows no sensitive value stays the value the tool threw.
    const other = new Error("no such account");
    assertEquals(shown(other).error, other);
    assertEquals(shown(7).error, 7);
    assertEquals(shown(null).error, null);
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
