import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";
import { clearModelProviders, registerModelProvider } from "#veryfront/provider";
import { encodeConversationRunEvents } from "#veryfront/agent/conversation/run-events.ts";
import { agent } from "#veryfront/agent/factory.ts";
import { createDefaultHostedChatRuntime } from "#veryfront/agent/hosted/default-chat-runtime.ts";
import {
  type AgentConfig,
  type AgentResponse,
  getTextFromParts,
  type Message,
} from "#veryfront/agent/types.ts";
import { AgentRuntime } from "#veryfront/agent/runtime/index.ts";
import { scriptedModel } from "#veryfront/agent/runtime/model-runtime.test-helpers.ts";

const RAW = "Contact user@example.org";
const MASKED = "Contact [EMAIL]";
const RAW_JSON = '{"count":2,"email":"user@example.org"}';
const MASKED_JSON = '{"count":2,"email":"[EMAIL]"}';

/** Each place a caller can read a streamed answer from. */
interface Outputs {
  stream: string;
  runEvents: string;
  onChunk?: string;
  saved?: string;
  /** `text` of the response passed to `onFinish`. */
  finalText?: string;
  /** Assistant message in the response passed to `onFinish`. */
  finalMessage: string;
  finalObject?: unknown;
}

type Mode = "agent()" | "direct runtime" | "hosted";
type Kind = "text" | "schema" | "no provider stream";

const everywhere = (text: string) => ({
  stream: text,
  runEvents: text,
  onChunk: text,
  saved: text,
  finalText: text,
  finalMessage: text,
});
/** An answer that a middleware returned is delivered, but not saved. */
const unsaved = (text: string) => ({ ...everywhere(text), saved: "" });
const hosted = (text: string) => ({ stream: text, runEvents: text, finalMessage: text });
const json = (email: string) => ({ count: 2, email });

/**
 * What agents answered before streamed answers could be masked. These values
 * were recorded by running this table against that version. Only change them to
 * change what existing agents return.
 */
const CASES: Array<[mode: Mode, kind: Kind, disabled: boolean, expected: Outputs]> = [
  ["agent()", "text", false, { ...everywhere(RAW), finalText: MASKED }],
  ["agent()", "text", true, everywhere(RAW)],
  ["agent()", "schema", false, {
    ...everywhere(RAW_JSON),
    finalText: MASKED_JSON,
    finalObject: json("[EMAIL]"),
  }],
  ["agent()", "schema", true, { ...everywhere(RAW_JSON), finalObject: json("user@example.org") }],
  ["agent()", "no provider stream", false, { ...unsaved(MASKED), finalMessage: RAW }],
  ["agent()", "no provider stream", true, unsaved(RAW)],
  ["direct runtime", "text", false, everywhere(RAW)],
  ["direct runtime", "text", true, everywhere(RAW)],
  ["direct runtime", "schema", false, {
    ...everywhere(RAW_JSON),
    finalObject: json("user@example.org"),
  }],
  ["direct runtime", "no provider stream", false, unsaved(RAW)],
  ["hosted", "text", false, hosted(RAW)],
];

/** `security` values that never had a meaning and leave the defaults on. */
const IGNORED_SETTINGS: unknown[] = [
  true,
  null,
  "mask",
  [],
  {},
  { filterStreamedPII: true },
  { output: true },
  { output: { filterPII: true } },
  { output: { filterStreamedPii: true } },
];

function reply(messages: Message[]): string {
  return messages.filter((message) => message.role === "assistant")
    .map((message) => getTextFromParts(message.parts)).join("");
}

function answerModel(text: string, provider: string) {
  return scriptedModel([{
    parts: [
      // Split inside the address.
      ...[text.slice(0, -8), text.slice(-8)].map((part) => ({
        type: "text-delta" as const,
        text: part,
      })),
      { type: "finish", finishReason: "stop" },
    ],
  }], { provider, modelId: `${provider}/answer` });
}

function collectEvents(events: Array<{ type: string; delta?: unknown }>) {
  return {
    stream: events.filter((event) => event.type === "text-delta")
      .map((event) => event.delta).join(""),
    runEvents: encodeConversationRunEvents(events as never)
      .filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
      .map((event) => event.delta).join(""),
  };
}

const QUESTION: Message[] = [{
  id: "request",
  role: "user",
  parts: [{ type: "text", text: "Contact?" }],
}];

async function run(mode: "agent()" | "direct runtime", kind: Kind, settings: object) {
  const text = kind === "schema" ? RAW_JSON : RAW;
  const model = answerModel(text, "test");
  Object.defineProperty(model, "runtimeCapabilities", { value: { structuredOutput: true } });
  const config = {
    model: model.modelId,
    system: "Answer.",
    memory: { type: "conversation" },
    resolveModelTransport: () => Promise.resolve({ model }),
    ...(kind === "schema"
      ? {
        outputSchema: defineSchema((v) => v.object({ count: v.number(), email: v.string() }))(),
      }
      : {}),
    ...(kind === "no provider stream"
      ? {
        middleware: [(): Promise<AgentResponse> =>
          Promise.resolve({
            text,
            messages: [{ id: "answer", role: "assistant", parts: [{ type: "text", text }] }],
            toolCalls: [],
            status: "completed",
          })],
      }
      : {}),
    ...settings,
  } as AgentConfig;
  const chunks: string[] = [];
  const finished: AgentResponse[] = [];
  const callbacks = {
    onChunk: (chunk: string) => chunks.push(chunk),
    onFinish: (response: AgentResponse) => finished.push(response),
  };
  const id = "stream-compatibility";
  const assistant = mode === "agent()"
    ? agent({ id, tools: false, skills: false, ...config })
    : new AgentRuntime(id, config);
  const response = assistant instanceof AgentRuntime
    ? new Response(await assistant.stream(QUESTION, {}, callbacks))
    : (await assistant.stream({ messages: QUESTION, ...callbacks })).toDataStreamResponse();
  const events = (await response.text()).split("\n")
    .filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
  assertEquals(finished.length, 1);
  const [final] = finished as [AgentResponse];
  return {
    ...collectEvents(events),
    onChunk: chunks.join(""),
    saved: reply(await assistant.getMemory().getMessages()),
    finalText: final.text,
    finalMessage: reply(final.messages),
    ...(final.object === undefined ? {} : { finalObject: final.object }),
  };
}

async function runHosted() {
  clearModelProviders();
  registerModelProvider("test", () => answerModel(RAW, "test"));
  try {
    const runtime = await createDefaultHostedChatRuntime({
      sourceIntegrationPolicy: { schemaVersion: 1, mode: "allowlist", integrations: {} },
      options: {
        projectId: "project-compatibility",
        authToken: "fixture-token",
        instructions: "Answer.",
        model: "test/answer",
        allowedTools: [],
      },
      config: { apiUrl: "https://api.example.com", apiMcpUrl: "https://api.example.com/mcp" },
      buildLocalTools: () => ({}),
      createRemoteToolSource: () => ({
        id: "empty",
        listTools: () => Promise.resolve([]),
        executeTool: () => Promise.reject(new Error("No remote tools")),
      }),
      preloadLatestConversationUserText: false,
    });
    const events: Array<{ type: string; delta?: unknown }> = [];
    let finalMessage = "";
    await withMockFetch(() => Promise.resolve(Response.json({ tools: [] })), async () => {
      const result = await runtime.agent.stream({
        messages: [],
        abortSignal: new AbortController().signal,
      });
      const stream = result.toUIMessageStream({
        onFinish: ({ responseMessage }) => {
          finalMessage = getTextFromParts(responseMessage.parts as Message["parts"]);
        },
      });
      for await (const chunk of stream) events.push(chunk as { type: string });
    });
    return { ...collectEvents(events), finalMessage };
  } finally {
    clearModelProviders();
  }
}

describe("streamed answers of agents without streaming masking", () => {
  for (const [mode, kind, disabled, expected] of CASES) {
    it(`${mode}, ${kind}, ${disabled ? "security: false" : "default"}`, async () => {
      const settings = disabled ? { security: false } : {};
      assertEquals(
        mode === "hosted" ? await runHosted() : await run(mode, kind, settings),
        expected,
      );
    });
  }

  for (const security of IGNORED_SETTINGS) {
    it(`treats security ${JSON.stringify(security)} as not set`, async () => {
      for (const mode of ["agent()", "direct runtime"] as const) {
        for (const kind of ["text", "no provider stream"] as const) {
          const expected = CASES.find((entry) =>
            entry[0] === mode && entry[1] === kind && !entry[2]
          )![3];
          assertEquals(await run(mode, kind, { security }), expected, `${mode}, ${kind}`);
        }
      }
    });
  }
});
