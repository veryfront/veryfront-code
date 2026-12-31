import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { createAgUiEncoderState, mapRuntimeStreamEventToAgUiEvents } from "../ag-ui/encoder.ts";
import { applyProviderReplayCheckpointsToMessages } from "./provider-replay.ts";
import { readAttachedProviderMetadata } from "./provider-metadata.ts";
import { agent } from "../factory.ts";
import { encodeConversationRunEvents } from "../conversation/run-events.ts";
import type { AgentResponse, Message } from "../types.ts";
import { AgentRuntime } from "./index.ts";
import { scriptedModel } from "./model-runtime.test-helpers.ts";
import { createMockResult, createSSECollector } from "./chat-stream-handler.test-helpers.ts";
import {
  createRuntimeStreamSource,
  createStreamState,
  processStream,
} from "./chat-stream-handler.ts";

function reasoning(messages: Message[]) {
  return messages.flatMap((m) => m.parts)
    .flatMap((p) => p.type === "reasoning" && "text" in p ? [p.text ?? ""] : [])
    .join("");
}

for (const mode of ["legacy", "shadow", "active"] as const) {
  for (const enabled of [false, true]) {
    it(`${mode} masks split reasoning with filterStreamedPII=${enabled}`, async () => {
      const model = scriptedModel([{
        parts: [
          { type: "reasoning-start", id: "r1" },
          { type: "reasoning-delta", id: "r1", delta: "think user@" },
          { type: "reasoning-delta", id: "r1", delta: "example.org" },
          { type: "reasoning-end", id: "r1", signature: "test-signature" },
          { type: "reasoning-start", id: "r2" },
          { type: "reasoning-delta", id: "r2", delta: " then 555-123-" },
          { type: "reasoning-delta", id: "r2", delta: "4567" },
          { type: "reasoning-end", id: "r2", signature: "clean-signature" },
          { type: "reasoning-start", id: "r3" },
          { type: "reasoning-delta", id: "r3", delta: " done" },
          { type: "reasoning-end", id: "r3", signature: "kept-signature" },
          { type: "text-delta", text: "Done." },
          { type: "finish", finishReason: "stop" },
        ],
      }]);
      const assistant = agent({
        system: "Answer.",
        model: model.modelId,
        tools: false,
        skills: false,
        memory: { type: "conversation" },
        ...(enabled ? { security: { output: { filterStreamedPII: true } } } : {}),
        resolveModelTransport: async () => ({ model }),
      });
      const runtime = new AgentRuntime(assistant.id, assistant.config, {
        streamLifecycleMode: mode,
      });
      const finished: AgentResponse[] = [];
      const response = new Response(
        await runtime.stream(
          [{
            id: "request",
            role: "user",
            parts: [{ type: "text", text: "Think?" }],
          }],
          {},
          { onFinish: (result) => finished.push(result) },
        ),
      );
      const events = (await response.text()).split("\n")
        .filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
      const expected = enabled
        ? "think [EMAIL] then [PHONE] done"
        : "think user@example.org then 555-123-4567 done";
      // A signature covers the original text, so a masked segment drops it.
      const signatures = enabled
        ? [undefined, undefined, "kept-signature"]
        : ["test-signature", "clean-signature", "kept-signature"];
      const state = createAgUiEncoderState();
      const agUi = events.flatMap((e) => mapRuntimeStreamEventToAgUiEvents(state, e));
      assertEquals({
        agUi: agUi.filter((e) => e.event === "ReasoningMessageContent").map((e) => e.payload.delta)
          .join(""),
        stream: events.filter((e) => e.type === "reasoning-delta").map((e) => e.delta).join(""),
        streamSigned: events.flatMap((e) => e.type === "reasoning-end" ? [e.signature] : []),
        run: encodeConversationRunEvents(events).filter((e) =>
          e.type === "REASONING_MESSAGE_CONTENT"
        ).map((e) => e.delta).join(""),
        saved: reasoning(await runtime.getMemory().getMessages()),
        signed: (await runtime.getMemory().getMessages()).flatMap((m) => m.parts)
          .flatMap((p) => p.type === "reasoning" && "signature" in p ? [p.signature] : []),
        finished: reasoning(finished[0]!.messages),
      }, {
        agUi: expected,
        stream: expected,
        run: expected,
        saved: expected,
        signed: signatures.filter((signature) => signature !== undefined),
        streamSigned: signatures,
        finished: expected,
      });
    });
  }
}

const rawText = ["Mail user@", "example.org now."];
const replayCases = [
  { name: "original", reasoning: "think user@example.org", text: "Mail user@example.org now." },
  { name: "masked", reasoning: "think [EMAIL]", text: "Mail [EMAIL] now." },
  { name: "altered", reasoning: "think someone else", text: "Mail [EMAIL] now." },
];

for (const visible of replayCases) {
  it(`replays original thinking from the private checkpoint for the ${visible.name} transcript`, () => {
    const raw = {
      type: "thinking",
      thinking: "think user@example.org",
      signature: "test-signature",
    };
    const message: Message = {
      id: "assistant",
      role: "assistant",
      parts: [
        { type: "reasoning", text: visible.reasoning },
        { type: "text", text: visible.text },
      ],
    };
    const blocks = [raw, ...rawText.map((text) => ({ type: "text", text }))];
    const apply = () =>
      applyProviderReplayCheckpointsToMessages([message], [{
        version: 1,
        messageId: message.id,
        provider: "anthropic",
        providerBlocks: blocks.map((block) => ({
          type: "provider-block",
          provider: "anthropic",
          block,
        })),
        providerBlockPositions: [0, 1, 2],
        totalPartCount: 3,
      }]);
    if (visible.name === "altered") {
      assertThrows(apply, Error, "checkpoint provider blocks do not match");
      return;
    }
    apply();
    assertEquals(readAttachedProviderMetadata(message), {
      anthropic: { rawAssistantMessages: [blocks] },
    });
    assertEquals(reasoning([message]), visible.reasoning);
  });
}

it("replays original thinking for a masked transcript split around a provider tool", () => {
  const thinking = {
    type: "thinking",
    thinking: "look up user@example.org",
    signature: "test-signature",
  };
  const providerCall = {
    type: "server_tool_use",
    id: "srvtool-1",
    name: "web_search",
    input: { query: "q" },
    caller: { type: "direct" },
  };
  const providerResult = {
    type: "web_search_tool_result",
    tool_use_id: providerCall.id,
    caller: { type: "direct" },
    content: [],
  };
  const trailingText = { type: "text", text: "Wrote to user@example.org." };
  const leading = {
    id: "assistant",
    role: "assistant",
    parts: [
      { type: "reasoning", text: "look up [EMAIL]" },
      {
        type: "tool-call",
        toolCallId: providerCall.id,
        toolName: providerCall.name,
        args: providerCall.input,
        providerExecuted: true,
      },
    ],
  } as Message;
  const tool = {
    id: "assistant",
    role: "tool",
    parts: [{
      type: "tool-result",
      toolCallId: providerCall.id,
      toolName: providerCall.name,
      result: [],
      providerExecuted: true,
    }],
  } as Message;
  const trailing = {
    id: "assistant",
    role: "assistant",
    parts: [{ type: "text", text: "Wrote to [EMAIL]." }],
  } as Message;
  const blocks = [thinking, providerCall, providerResult, trailingText];
  applyProviderReplayCheckpointsToMessages([leading, tool, trailing], [{
    version: 1,
    messageId: "assistant",
    provider: "anthropic",
    providerBlocks: blocks.map((block) => ({
      type: "provider-block",
      provider: "anthropic",
      block,
    })),
    providerBlockPositions: [0, 1, 2, 3],
    totalPartCount: 4,
  }]);
  assertEquals(readAttachedProviderMetadata(leading), {
    anthropic: { rawAssistantMessages: [[thinking, providerCall]] },
  });
  assertEquals(readAttachedProviderMetadata(trailing), {
    anthropic: { rawAssistantMessages: [[providerResult, trailingText]] },
  });
  assertEquals(reasoning([leading]), "look up [EMAIL]");
});

it("replays a structured answer masked as JSON", () => {
  const raw = { type: "thinking", thinking: "plan", signature: "test-signature" };
  const text = { type: "text", text: '{"note":"a\\nuser@example.org"}' };
  const message: Message = {
    id: "assistant",
    role: "assistant",
    parts: [
      { type: "reasoning", text: "plan" },
      { type: "text", text: '{"note":"a\\n[EMAIL]"}' },
    ],
  };
  applyProviderReplayCheckpointsToMessages([message], [{
    version: 1,
    messageId: message.id,
    provider: "anthropic",
    providerBlocks: [raw, text].map((block) => ({
      type: "provider-block",
      provider: "anthropic",
      block,
    })),
    providerBlockPositions: [0, 1],
    totalPartCount: 2,
  }]);
  assertEquals(readAttachedProviderMetadata(message), {
    anthropic: { rawAssistantMessages: [[raw, text]] },
  });
});

it("active masks reasoning split around a provider tool result", async () => {
  const { events, controller, encoder } = createSSECollector();
  const state = createStreamState();
  const parts = [
    { type: "reasoning-start", id: "r1" },
    { type: "reasoning-delta", id: "r1", delta: "ask user@" },
    {
      type: "tool-call",
      toolCallId: "search",
      toolName: "web_search",
      input: { query: "q" },
      providerExecuted: true,
    },
    {
      type: "tool-result",
      toolCallId: "search",
      toolName: "web_search",
      output: [],
      providerExecuted: true,
    },
    { type: "reasoning-delta", id: "r1", delta: "example.org" },
    { type: "reasoning-end", id: "r1" },
    { type: "finish", finishReason: "stop", totalUsage: null },
  ];
  await processStream(
    createRuntimeStreamSource(() => createMockResult(parts)),
    state,
    controller,
    encoder,
    "text-1",
    {
      filterPII: true,
      streamLifecycleMode: "active",
      providerExecutedToolNames: ["web_search"],
    },
  );
  const streamed = events.flatMap((event) =>
    event.type === "reasoning-delta" && typeof event.delta === "string" ? [event.delta] : []
  ).join("");
  assertEquals(
    { streamed, saved: state.reasoningParts.map((part) => part.text).join("") },
    { streamed: "ask [EMAIL]", saved: "ask [EMAIL]" },
  );
});
