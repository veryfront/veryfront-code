import "#veryfront/schemas/_test-setup.ts";
import {
  assert,
  assertEquals,
  assertMatch,
  assertStrictEquals,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ChatToolResultPart, ChatUiMessage, ProviderModelMessage } from "./types.ts";
import {
  getProviderModelMessageSourceId,
  withProviderModelMessageSourceId,
} from "./conversation.ts";
import { repairToolPairsForPreparation } from "./provider-message-tool-pair-repair.ts";
import type {
  HistoricalToolInputCompactionDiagnostic,
  HistoricalToolOutputCompactionDiagnostic,
} from "./message-prep.ts";
import {
  compactForStep,
  compactHistoricalUiMessageToolInputs,
  compressTurn,
  dedupeToolHistory,
  enforceTokenBudget,
  estimateTokens,
  maskOldToolOutputs,
  prepareProviderModelMessagesFromUiMessages,
  repairToolPairs,
  rewriteUnsupportedFilePartsAsAnnotations,
  sanitizeProviderModelMessages,
  stripPendingToolParts,
} from "./message-prep.ts";

const GITHUB_PR_DIFF_INPUT = { owner: "veryfront", repo: "veryfront-code", pull_number: 3092 };
const GITHUB_LIST_PRS_INPUT = { owner: "veryfront", repo: "veryfront-code" };

type ReplayMessage = {
  id: string;
  role: ChatUiMessage["role"];
  parts: unknown[];
};

function assistantReplayMessage(parts: unknown[], id = "assistant-1"): ReplayMessage {
  return { id, role: "assistant", parts };
}

function toolReplayMessage(parts: unknown[], id = "assistant-1:tool"): ReplayMessage {
  return { id, role: "tool", parts };
}

function userReplayMessage(text: string, id = "user-1"): ReplayMessage {
  return { id, role: "user", parts: [textReplayPart(text)] };
}

function textReplayPart(text: string): unknown {
  return { type: "text" as const, text };
}

function dynamicToolReplayPart(
  toolCallId: string,
  toolName: string,
  input: unknown,
  state = "input-available",
  output?: unknown,
): unknown {
  return output === undefined
    ? { type: "dynamic-tool" as const, toolName, toolCallId, state, input }
    : { type: "dynamic-tool" as const, toolName, toolCallId, state, input, output };
}

function rawToolCallReplayPart(
  id: string,
  name: string,
  input: unknown,
  state = "pending",
): unknown {
  return { type: "tool_call" as const, id, name, state, input };
}

function rawToolResultReplayPart(toolCallId: string, output: unknown, toolName?: string): unknown {
  return toolName
    ? { type: "tool_result" as const, tool_call_id: toolCallId, tool_name: toolName, output }
    : { type: "tool_result" as const, tool_call_id: toolCallId, output };
}

function stripReplayMessages(messages: ReplayMessage[]): unknown {
  return stripPendingToolParts(messages as unknown as ChatUiMessage[]) as unknown;
}

Deno.test("estimateTokens handles cyclic and non-JSON runtime values", () => {
  const value: Record<string, unknown> = { big: 42n, notANumber: Number.NaN };
  value.self = value;

  assertEquals(
    estimateTokens(value),
    Math.ceil('{"big":"42","notANumber":null,"self":"[Circular]"}'.length / 4),
  );
});

Deno.test("historical compaction validates limits and handles cyclic tool input", () => {
  const input: Record<string, unknown> = {
    path: "src/example.ts",
    content: "x".repeat(2_000),
  };
  input.self = input;
  const messages = [
    userReplayMessage("Create the file.", "user-old"),
    assistantReplayMessage([
      dynamicToolReplayPart(
        "tool-cyclic",
        "update_file",
        input,
        "output-available",
        { ok: true },
      ),
    ]),
    userReplayMessage("Continue.", "user-current"),
  ] as unknown as ChatUiMessage[];

  const compacted = compactHistoricalUiMessageToolInputs(messages);
  assertStringIncludes(JSON.stringify(compacted), "historical_tool_input_summary");

  assertThrows(
    () =>
      compactHistoricalUiMessageToolInputs(messages, {
        limits: { charsPerToken: 0 },
      }),
    TypeError,
    "charsPerToken",
  );
  assertThrows(
    () =>
      compactHistoricalUiMessageToolInputs(messages, {
        resolvePolicy: () => ({
          compactCompletedInput: true,
          compactAfterChars: -1,
        }),
      }),
    TypeError,
    "compactAfterChars",
  );
});

Deno.test("repairToolPairs moves a later tool result immediately after the matching tool call", () => {
  const messages = [
    {
      role: "user" as const,
      content: [{ type: "text" as const, text: "I want to build a bank" }],
    },
    {
      role: "assistant" as const,
      content: [
        { type: "text" as const, text: "Let me gather one more detail first." },
        {
          type: "tool-call" as const,
          toolCallId: "tool-form",
          toolName: "form_input",
          input: { title: "Bank builder intake" },
        },
      ],
    },
    {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "Waiting for your response." }],
    },
    {
      role: "tool" as const,
      content: [
        {
          type: "tool-result" as const,
          toolCallId: "tool-form",
          toolName: "form_input",
          output: {
            type: "json" as const,
            value: {
              submitted: true,
              values: {
                bank_type: "dashboard",
              },
            },
          },
        },
      ],
    },
  ];

  const repaired = repairToolPairs(messages);
  const serialized = JSON.stringify(repaired);
  const toolResultMatches = serialized.match(/"toolCallId":"tool-form"/g) ?? [];
  const unavailableMatches = serialized.match(/\[tool result unavailable\]/g) ?? [];

  assertEquals(toolResultMatches.length, 2);
  assertEquals(unavailableMatches.length, 0);
  assertEquals(repaired, [messages[0]!, messages[1]!, messages[3]!, messages[2]!]);
});

Deno.test("repairToolPairs never steals a matching result from a later user turn", () => {
  const messages = [
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "reused-tool-id",
        toolName: "lookup",
        input: {},
      }],
    },
    { role: "user", content: "Start a new turn." },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "reused-tool-id",
        toolName: "lookup",
        output: { type: "json", value: { from: "later turn" } },
      }],
    },
  ] satisfies ProviderModelMessage[];

  assertEquals(repairToolPairs(messages), [
    messages[0]!,
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "reused-tool-id",
        toolName: "lookup",
        output: { type: "text", value: "[tool result unavailable]" },
      }],
    },
    messages[1]!,
    messages[2]!,
  ]);
});

Deno.test("repairToolPairs leaves a provider-executed call whose result is the next tool message", () => {
  const messages = [
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "srv-search",
        toolName: "web_search",
        input: { query: "veryfront" },
        providerExecuted: true,
      }],
    },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "srv-search",
        toolName: "web_search",
        output: { type: "json", value: { results: [] } },
      }],
    },
  ] satisfies ProviderModelMessage[];

  const repaired = repairToolPairs(messages);

  assertStrictEquals(repaired, messages, "an already-paired turn must not be rewritten");
  assertEquals(
    JSON.stringify(repaired).match(/\[tool result unavailable\]/g),
    null,
    "the provider result that follows the call must not be shadowed by a placeholder",
  );
});

Deno.test("repairToolPairs appends an inline placeholder for an unanswered provider-executed call", () => {
  const messages = [
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "srv-fetch",
        toolName: "web_fetch",
        input: { url: "https://example.com" },
        providerExecuted: true,
      }],
    },
  ] satisfies ProviderModelMessage[];

  assertEquals(repairToolPairs(messages), [
    {
      role: "assistant",
      content: [
        messages[0]!.content[0]!,
        {
          type: "tool-result",
          toolCallId: "srv-fetch",
          toolName: "web_fetch",
          output: { type: "text", value: "[tool result unavailable]" },
        },
      ],
    },
  ]);
});

Deno.test("repairToolPairs leaves checkpoint-preserved provider calls unresolved", () => {
  const sourceId = "assistant-checkpoint";
  const message = withProviderModelMessageSourceId({
    role: "assistant",
    content: [{
      type: "tool-call",
      toolCallId: "srv-deferred",
      toolName: "mcp_deferred",
      input: { query: "later" },
    }],
  }, sourceId);

  assertEquals(
    repairToolPairsForPreparation([message], [sourceId]),
    [message],
  );
});

Deno.test("dedupeToolHistory scopes reused checkpoint call ids to transcript segments", () => {
  const call = {
    type: "tool-call" as const,
    toolCallId: "reused-provider-call",
    toolName: "web_search",
    input: { query: "one" },
  };
  const result = {
    type: "tool-result" as const,
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    output: { type: "json" as const, value: [] },
  };
  const messages = [
    withProviderModelMessageSourceId({ role: "assistant", content: [call] }, "checkpoint-1"),
    withProviderModelMessageSourceId({ role: "tool", content: [result] }, "checkpoint-1"),
    { role: "user" as const, content: "Start another turn" },
    withProviderModelMessageSourceId({
      role: "assistant",
      content: [{ ...call, input: { query: "two" } }],
    }, "checkpoint-2"),
    withProviderModelMessageSourceId({ role: "tool", content: [result] }, "checkpoint-2"),
  ];

  assertEquals(dedupeToolHistory(messages), messages);
});

Deno.test("dedupeToolHistory preserves completed reuse only with distinct trusted source identities", () => {
  const call = { type: "tool-call" as const, toolCallId: "reused", toolName: "lookup", input: {} };
  const result = {
    type: "tool-result" as const,
    toolCallId: "reused",
    toolName: "lookup",
    output: { type: "json" as const, value: [] },
  };
  const messages = [
    withProviderModelMessageSourceId({ role: "assistant", content: [call] }, "call-1"),
    withProviderModelMessageSourceId({ role: "tool", content: [result] }, "result-1"),
    withProviderModelMessageSourceId({ role: "assistant", content: [call] }, "call-2"),
    withProviderModelMessageSourceId({ role: "tool", content: [result] }, "result-2"),
  ];
  assertEquals(dedupeToolHistory(messages, ["call-1", "result-1", "call-2", "result-2"]), messages);
  assertEquals(dedupeToolHistory(messages).length, 2);
  assertEquals(dedupeToolHistory(messages, ["call-1", "call-2", "result-2"]).length, 2);
  const sameSource = [
    ...messages.slice(0, 2),
    withProviderModelMessageSourceId({ role: "assistant", content: [call] }, "call-1"),
    messages[3]!,
  ];
  assertEquals(dedupeToolHistory(sameSource, ["call-1", "result-1", "result-2"]).length, 2);
});

Deno.test("repairToolPairs leaves a provider-executed call whose result is already inline", () => {
  const messages = [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "srv-exec",
          toolName: "code_execution",
          input: { code: "1 + 1" },
          providerExecuted: true,
        },
        {
          type: "tool-result",
          toolCallId: "srv-exec",
          toolName: "code_execution",
          output: { type: "json", value: { stdout: "2" } },
        },
      ],
    },
  ] satisfies ProviderModelMessage[];

  const repaired = repairToolPairs(messages);

  assertStrictEquals(repaired, messages, "an inline provider result must not be rewritten");
  assertEquals(
    JSON.stringify(repaired).match(/\[tool result unavailable\]/g),
    null,
    "the inline provider result must not be duplicated by a placeholder",
  );
});

Deno.test("repairToolPairs keeps unrelated results when pulling one out of a later tool message", () => {
  const unrelatedResult = {
    type: "tool-result",
    toolCallId: "call-z",
    toolName: "lookup",
    output: { type: "json", value: { from: "unrelated call" } },
  } satisfies ChatToolResultPart;
  const otherPendingResult = {
    type: "tool-result",
    toolCallId: "call-b",
    toolName: "lookup",
    output: { type: "json", value: { from: "other pending call" } },
  } satisfies ChatToolResultPart;
  const matchingResult = {
    type: "tool-result",
    toolCallId: "call-a",
    toolName: "lookup",
    output: { type: "json", value: { from: "matching call" } },
  } satisfies ChatToolResultPart;
  const messages = [
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "call-a", toolName: "lookup", input: {} }],
    },
    { role: "assistant", content: [{ type: "text", text: "Still working." }] },
    { role: "tool", content: [unrelatedResult] },
    { role: "tool", content: [otherPendingResult, matchingResult] },
  ] satisfies ProviderModelMessage[];

  assertEquals(repairToolPairs(messages), [
    messages[0]!,
    { role: "tool", content: [matchingResult] },
    messages[1]!,
    messages[2]!,
    { role: "tool", content: [otherPendingResult] },
  ]);
});

Deno.test("repairToolPairs prepends a recovered result into the adjacent tool message", () => {
  const adjacentResult = {
    type: "tool-result",
    toolCallId: "call-c",
    toolName: "lookup",
    output: { type: "json", value: { from: "already adjacent" } },
  } satisfies ChatToolResultPart;
  const strandedResult = {
    type: "tool-result",
    toolCallId: "call-a",
    toolName: "lookup",
    output: { type: "json", value: { from: "stranded result" } },
  } satisfies ChatToolResultPart;
  const messages = [
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "call-a", toolName: "lookup", input: {} }],
    },
    { role: "tool", content: [adjacentResult] },
    { role: "assistant", content: [{ type: "text", text: "Still working." }] },
    { role: "tool", content: [strandedResult] },
  ] satisfies ProviderModelMessage[];

  assertEquals(repairToolPairs(messages), [
    messages[0]!,
    { role: "tool", content: [strandedResult, adjacentResult] },
    messages[2]!,
  ]);
});

Deno.test("repairToolPairs stops scanning for a stranded result at the next user turn", () => {
  const messages = [
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "call-a", toolName: "lookup", input: {} }],
    },
    { role: "assistant", content: [{ type: "text", text: "Still working." }] },
    { role: "user", content: "Start a new turn." },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "call-a",
        toolName: "lookup",
        output: { type: "json", value: { from: "later turn" } },
      }],
    },
  ] satisfies ProviderModelMessage[];

  assertEquals(repairToolPairs(messages), [
    messages[0]!,
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "call-a",
        toolName: "lookup",
        output: { type: "text", value: "[tool result unavailable]" },
      }],
    },
    messages[1]!,
    messages[2]!,
    messages[3]!,
  ]);
});

Deno.test("sanitizeProviderModelMessages drops inline preview screenshots but keeps other data-URL images", () => {
  const messages = [
    {
      role: "assistant",
      content: [
        {
          type: "file",
          mediaType: "image/png",
          filename: "preview-screenshot.png",
          url: "data:image/png;base64,AAAA",
        },
        {
          type: "file",
          mediaType: "image/png",
          filename: "diagram.png",
          url: "data:image/png;base64,AAAA",
        },
      ],
    },
  ] as unknown as ProviderModelMessage[];

  assertEquals(
    sanitizeProviderModelMessages(messages),
    [{
      role: "assistant",
      content: [{
        type: "file",
        mediaType: "image/png",
        filename: "diagram.png",
        url: "data:image/png;base64,AAAA",
      }],
    }],
    "inline preview screenshots must be dropped from provider history while other data-URL images survive",
  );
});

Deno.test("sanitizeProviderModelMessages drops malformed and role-incompatible parts", () => {
  const malformed = [
    {
      role: "user",
      content: [
        { type: "data-private", data: { secret: true } },
        { type: "text", text: "Keep me" },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "", toolName: "broken", input: {} },
        { type: "text", text: "Also keep me" },
      ],
    },
    {
      role: "tool",
      content: [{ type: "text", text: "not a tool result" }],
    },
    {
      role: "system",
      content: { unexpected: true },
    },
  ] as unknown as ProviderModelMessage[];

  assertEquals(sanitizeProviderModelMessages(malformed), [
    { role: "user", content: [{ type: "text", text: "Keep me" }] },
    { role: "assistant", content: [{ type: "text", text: "Also keep me" }] },
  ]);
});

Deno.test("maskOldToolOutputs masks large historical tool outputs and removes stale reasoning before the latest user turn", () => {
  const messages = [
    { role: "user", content: "run the check" },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "old private chain" },
        {
          type: "tool-call",
          toolCallId: "call-1",
          toolName: "bash",
          input: { command: "npm test" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "bash",
          output: { type: "json", value: { exitCode: 0, stdout: "x".repeat(600) } },
        },
      ],
    },
    { role: "user", content: "now summarize it" },
  ] satisfies ProviderModelMessage[];

  const masked = maskOldToolOutputs(messages);

  assertEquals(masked[1], {
    role: "assistant",
    content: [{
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "bash",
      input: { command: "npm test" },
    }],
  });
  assertStringIncludes(JSON.stringify(masked[2]), "[Command: npm test — exit 0, output omitted");
  assertEquals(masked[3], messages[3]);
});

Deno.test("maskOldToolOutputs preserves checkpointed historical reasoning", () => {
  const messages = [
    { role: "user", content: "run the check" },
    withProviderModelMessageSourceId(
      { role: "assistant", content: [{ type: "reasoning", text: "signed transcript thinking" }] },
      "assistant-1",
    ),
    { role: "user", content: "now summarize it" },
  ] satisfies ProviderModelMessage[];

  const preserved = maskOldToolOutputs(messages, {
    preserveSourceMessageIds: ["assistant-1"],
  });

  assertEquals(preserved[1], messages[1]);
});

Deno.test("maskOldToolOutputs preserves checkpointed historical provider tool outputs", () => {
  const messages = [
    { role: "user", content: "run the provider tool" },
    withProviderModelMessageSourceId(
      {
        role: "assistant",
        content: [{
          type: "tool-call",
          toolCallId: "srvtool-1",
          toolName: "web_fetch",
          input: { url: "https://veryfront.com/docs" },
          providerExecuted: true,
        }],
      },
      "assistant-1",
    ),
    withProviderModelMessageSourceId(
      {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: "srvtool-1",
          toolName: "web_fetch",
          output: { type: "json", value: { content: "x".repeat(600) } },
        }],
      },
      "assistant-1",
    ),
    { role: "user", content: "continue" },
  ] satisfies ProviderModelMessage[];

  const preserved = maskOldToolOutputs(messages, {
    preserveSourceMessageIds: ["assistant-1"],
  });

  assertEquals(preserved[2], messages[2]);
});

Deno.test("maskOldToolOutputs preserves a preceding readFile result while masking other tool results", () => {
  const messages = [
    { role: "user", content: "gather context" },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call-search",
          toolName: "web_search",
          input: { query: "veryfront" },
        },
        {
          type: "tool-call",
          toolCallId: "call-read",
          toolName: "readFile",
          input: { path: "src/app.ts" },
        },
        {
          type: "tool-call",
          toolCallId: "call-fetch",
          toolName: "web_fetch",
          input: { url: "https://example.com/doc" },
        },
        {
          type: "tool-call",
          toolCallId: "call-task",
          toolName: "task",
          input: { description: "summarize" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-search",
          toolName: "web_search",
          output: {
            type: "json",
            value: [{
              title: "Veryfront docs",
              url: "https://veryfront.com/docs",
              snippet: "s".repeat(400),
              encryptedContent: "e".repeat(400),
            }],
          },
        },
        {
          type: "tool-result",
          toolCallId: "call-read",
          toolName: "readFile",
          output: { type: "json", value: "f".repeat(600) },
        },
        {
          type: "tool-result",
          toolCallId: "call-fetch",
          toolName: "web_fetch",
          output: { type: "json", value: "p".repeat(600) },
        },
        {
          type: "tool-result",
          toolCallId: "call-task",
          toolName: "task",
          output: {
            type: "json",
            value: {
              success: true,
              description: "summarize",
              result: "r".repeat(600),
              noise: "n".repeat(200),
            },
          },
        },
      ],
    },
    { role: "user", content: "now answer" },
  ] satisfies ProviderModelMessage[];

  const masked = maskOldToolOutputs(messages);
  const maskedContent = masked[2]?.content;
  if (!Array.isArray(maskedContent)) throw new Error("expected a masked tool content array");
  const outputValue = (index: number): string =>
    String((maskedContent[index] as { output: { value: unknown } }).output.value);

  assertEquals(
    outputValue(0).includes("encryptedContent"),
    false,
    "provider encryptedContent must be stripped from replayed web_search results",
  );
  assertEquals(
    JSON.parse(outputValue(0)),
    [{
      snippet: "s".repeat(400),
      title: "Veryfront docs",
      url: "https://veryfront.com/docs",
    }],
    "web_search masking must keep the per-item title, url and snippet",
  );
  assertEquals(
    outputValue(1),
    "f".repeat(600),
    "the preceding turn's readFile result must remain available for a follow-up edit",
  );
  assertEquals(
    outputValue(2),
    "[Fetched: https://example.com/doc — content omitted (602 chars)]",
    "web_fetch results must collapse to a url-only placeholder",
  );
  assertEquals(
    JSON.parse(outputValue(3)),
    {
      description: "summarize",
      result: `${"r".repeat(500)}…`,
      success: true,
    },
    "task results must keep success, description and a truncated result and drop everything else",
  );
});

for (const toolName of ["veryfront__get_file", "veryfront__readFile"]) {
  Deno.test(`maskOldToolOutputs preserves preceding ${toolName} and masks it after another turn`, () => {
    const marker = `VERYFRONT_FILE_READ_MARKER:${"x".repeat(600)}`;
    const precedingTurn = [
      { role: "user", content: "Read src/app.ts." },
      {
        role: "assistant",
        content: [{
          type: "tool-call",
          toolCallId: "call-veryfront-read",
          toolName,
          input: toolName === "veryfront__get_file"
            ? { file_path: "src/app.ts" }
            : { path: "src/app.ts" },
        }],
      },
      {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: "call-veryfront-read",
          toolName,
          output: { type: "json", value: { content: marker } },
        }],
      },
      { role: "user", content: "Apply the change." },
    ] satisfies ProviderModelMessage[];

    assertStringIncludes(JSON.stringify(maskOldToolOutputs(precedingTurn)), marker);

    const older = maskOldToolOutputs([
      ...precedingTurn,
      { role: "assistant", content: "I applied the change." },
      { role: "user", content: "Now explain it." },
    ]);
    const serializedOlder = JSON.stringify(older);
    assertEquals(serializedOlder.includes(marker), false);
    assertStringIncludes(serializedOlder, "[File read: src/app.ts");
  });
}

Deno.test("maskOldToolOutputs does not preserve an older file read with a reused tool call id", () => {
  const oldMarker = `OLD_REUSED_FILE_READ:${"o".repeat(600)}`;
  const recentMarker = `RECENT_REUSED_FILE_READ:${"r".repeat(600)}`;
  const masked = maskOldToolOutputs([
    { role: "user", content: "Read the old file." },
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "reused-read-id",
        toolName: "get_file",
        input: { path: "src/old.ts" },
      }],
    },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "reused-read-id",
        toolName: "get_file",
        output: { type: "json", value: { content: oldMarker } },
      }],
    },
    { role: "user", content: "Read the current file." },
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "reused-read-id",
        toolName: "get_file",
        input: { path: "src/current.ts" },
      }],
    },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "reused-read-id",
        toolName: "get_file",
        output: { type: "json", value: { content: recentMarker } },
      }],
    },
    { role: "user", content: "Apply the current-file edit." },
  ]);

  const serialized = JSON.stringify(masked);
  assertEquals(serialized.includes(oldMarker), false);
  assertStringIncludes(serialized, recentMarker);
});

Deno.test("maskOldToolOutputs masks an orphan file read before the first user message", () => {
  const orphanMarker = `ORPHAN_FILE_READ:${"x".repeat(600)}`;
  const masked = maskOldToolOutputs([
    { role: "system", content: "System instructions." },
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "orphan-read",
        toolName: "get_file",
        input: { path: "src/orphan.ts" },
      }],
    },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "orphan-read",
        toolName: "get_file",
        output: { type: "json", value: { content: orphanMarker } },
      }],
    },
    { role: "user", content: "Start the conversation." },
  ]);

  const serialized = JSON.stringify(masked);
  assertEquals(serialized.includes(orphanMarker), false);
  assertStringIncludes(serialized, "[File read: src/orphan.ts");
});

Deno.test("enforceTokenBudget can compress a large preceding-turn file read after masking", () => {
  const fileMarker = `BUDGETED_PRECEDING_FILE_READ:${"x".repeat(8_000)}`;
  const masked = maskOldToolOutputs([
    { role: "user", content: "Set up the task." },
    { role: "assistant", content: "Ready." },
    { role: "user", content: "Read src/app.ts." },
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "budgeted-read",
        toolName: "get_file",
        input: { path: "src/app.ts" },
      }],
    },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "budgeted-read",
        toolName: "get_file",
        output: { type: "json", value: { content: fileMarker } },
      }],
    },
    { role: "user", content: "Apply the edit." },
  ]);

  assertStringIncludes(JSON.stringify(masked), fileMarker);
  const compacted = enforceTokenBudget(masked, 100);
  assertEquals(JSON.stringify(compacted).includes(fileMarker), false);
  assertStringIncludes(JSON.stringify(compacted), "[Compressed:");
});

Deno.test("maskOldToolOutputs retains recent bounded collection identities for follow-up reads", () => {
  const result = {
    data: [{ id: "event-real-id", summary: "Test event", description: "details ".repeat(100) }],
    nextPageToken: "page-two",
  };
  const messages = [
    { role: "user", content: "list my events" },
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "list",
        toolName: "fixture__list_resources",
        input: {},
      }],
    },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "list",
        toolName: "fixture__list_resources",
        output: { type: "json", value: result },
      }],
    },
    { role: "user", content: "open the test event" },
  ] satisfies ProviderModelMessage[];
  assertEquals(maskOldToolOutputs(messages)[2], messages[2]);
  const replayed: ProviderModelMessage[] = structuredClone(messages);
  const replayedTool = replayed[2];
  if (replayedTool?.role !== "tool") throw new Error("expected replayed tool result");
  replayedTool.content[0]!.output = { type: "json", value: { type: "json", value: result } };
  assertEquals(maskOldToolOutputs(replayed)[2], replayed[2]);
  replayedTool.content[0]!.output = { type: "text", value: JSON.stringify(result) };
  assertEquals(maskOldToolOutputs(replayed)[2], replayed[2]);
  const bounded = {
    data: Array.from({ length: 55 }, (_, index) => ({
      id: `resource-${index.toString().padStart(3, "0")}`,
      name: 'A "quoted" resource',
      kind: "file",
    })),
    nextPageToken: "next-page",
  };
  assert(JSON.stringify(bounded).length < 4096);
  assert(JSON.stringify(JSON.stringify(bounded)).length > 4096);
  const oversized = { data: [{ id: "resource", description: "x".repeat(4096) }] };
  for (const page of [bounded, oversized]) {
    for (
      const output of [
        { type: "json", value: page },
        { type: "text", value: JSON.stringify(page) },
        { type: "json", value: { type: "json", value: page } },
        { type: "json", value: { type: "text", value: JSON.stringify(page) } },
        { type: "text", value: JSON.stringify({ type: "json", value: page }) },
      ] as const
    ) {
      replayedTool.content[0]!.output = output;
      const compacted = maskOldToolOutputs(replayed)[2];
      if (
        page === bounded &&
        (typeof output.value === "string"
            ? output.value.length
            : JSON.stringify(output.value).length) <= 4096
      ) assertEquals(compacted, replayed[2]);
      else assertStringIncludes(JSON.stringify(compacted), "output omitted");
    }
  }
  // Exercise the inclusive limit with each supported provider transport.
  for (const length of [4096, 4097]) {
    const page = { data: [{ id: "resource", description: "" }] };
    page.data[0]!.description = "x".repeat(length - JSON.stringify(page).length);
    assertEquals(JSON.stringify(page).length, length);
    for (
      const output of [
        { type: "json", value: page },
        { type: "text", value: JSON.stringify(page) },
        { type: "json", value: { type: "json", value: page } },
        { type: "json", value: { type: "text", value: JSON.stringify(page) } },
        { type: "text", value: JSON.stringify({ type: "json", value: page }) },
      ] as const
    ) {
      replayedTool.content[0]!.output = output;
      const compacted = maskOldToolOutputs(replayed)[2];
      if (
        length === 4096 &&
        (typeof output.value === "string"
            ? output.value.length
            : JSON.stringify(output.value).length) <= 4096
      ) assertEquals(compacted, replayed[2]);
      else assertStringIncludes(JSON.stringify(compacted), "output omitted");
    }
  }
  // An unrelated object or primitive must not receive collection retention.
  for (const value of [{ description: "x".repeat(1000) }, "x".repeat(1000)]) {
    replayedTool.content[0]!.output = { type: "json", value };
    assertStringIncludes(JSON.stringify(maskOldToolOutputs(replayed)[2]), "output omitted");
  }
  const older = maskOldToolOutputs([...messages, { role: "assistant", content: "done" }, {
    role: "user",
    content: "another request",
  }]);
  assertStringIncludes(JSON.stringify(older[2]), "output omitted");
  const large: ProviderModelMessage[] = structuredClone(messages);
  const tool = large[2];
  if (tool?.role !== "tool") throw new Error("expected tool result");
  tool.content[0]!.output = {
    type: "json",
    value: { data: [{ id: "event-real-id", description: "x".repeat(5000) }] },
  };
  assertStringIncludes(JSON.stringify(maskOldToolOutputs(large)[2]), "output omitted");
});

Deno.test("maskOldToolOutputs applies email summary policy to recent collection transports", () => {
  for (const key of ["data", "messages"]) {
    const page = {
      [key]: [{
        id: "message-real-id",
        threadId: "thread-real-id",
        subject: "Follow-up message",
        body: "BODY_MUST_BE_OMITTED".repeat(50),
        providerPrivate: "PROVIDER_FIELD_MUST_BE_OMITTED",
      }],
      nextPageToken: "page-two",
      debug: "DEBUG_MUST_BE_OMITTED",
    };
    assert(JSON.stringify(page).length > 500);
    assert(JSON.stringify(page).length < 4096);
    for (
      const output of [
        { type: "json", value: page },
        { type: "text", value: JSON.stringify(page) },
        { type: "json", value: { type: "json", value: page } },
        { type: "json", value: { type: "text", value: JSON.stringify(page) } },
        { type: "text", value: JSON.stringify({ type: "json", value: page }) },
      ] as const
    ) {
      const messages = [
        { role: "user", content: "List mail." },
        {
          role: "assistant",
          content: [{
            type: "tool-call",
            toolCallId: "email-list",
            toolName: "gmail__list_emails",
            input: {},
          }],
        },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: "email-list",
            toolName: "gmail__list_emails",
            output,
          }],
        },
        { role: "user", content: "Open the first message." },
      ] satisfies ProviderModelMessage[];
      const serialized = JSON.stringify(maskOldToolOutputs(messages)[2]);
      assertStringIncludes(serialized, "message-real-id");
      assertStringIncludes(serialized, "thread-real-id");
      assertStringIncludes(serialized, "page-two");
      assertEquals(serialized.includes("BODY_MUST_BE_OMITTED"), false);
      assertEquals(serialized.includes("PROVIDER_FIELD_MUST_BE_OMITTED"), false);
      assertEquals(serialized.includes("DEBUG_MUST_BE_OMITTED"), false);
    }
  }
});

Deno.test("maskOldToolOutputs keeps compact email metadata for historical email list results", () => {
  const messages = [
    { role: "user", content: "check my inbox" },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call-email-list",
          toolName: "gmail__list_emails",
          input: { labelIds: ["INBOX"], maxResults: 30 },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-email-list",
          toolName: "gmail__list_emails",
          output: {
            type: "json",
            value: {
              messages: [
                {
                  id: "msg-1",
                  threadId: "thread-1",
                  from: "Sender <sender@example.com>",
                  to: "koji@example.com",
                  subject: "Suspicious offer",
                  date: "Thu, 28 May 2026 10:00:00 +0000",
                  snippet: "This is enough to identify the email.",
                  labelIds: ["INBOX"],
                  body: "large message body ".repeat(100),
                  payload: { headers: Array.from({ length: 40 }, (_, index) => ({ index })) },
                },
              ],
              nextPageToken: "next-page",
              resultSizeEstimate: 201,
              debug: "internal detail ".repeat(100),
            },
          },
        },
      ],
    },
    { role: "user", content: "archive the suspicious one" },
  ] satisfies ProviderModelMessage[];

  const masked = maskOldToolOutputs(messages);
  const toolMessage = masked[2];
  if (toolMessage?.role !== "tool") {
    throw new Error("expected tool message");
  }
  const output = toolMessage.content[0]?.output;
  if (output?.type !== "text") {
    throw new Error("expected compacted text output");
  }
  const compacted = JSON.parse(output.value);

  assertEquals(compacted.messages, [
    {
      id: "msg-1",
      threadId: "thread-1",
      from: "Sender <sender@example.com>",
      to: "koji@example.com",
      subject: "Suspicious offer",
      date: "Thu, 28 May 2026 10:00:00 +0000",
      snippet: "This is enough to identify the email.",
      labelIds: ["INBOX"],
    },
  ]);
  assertEquals(compacted.nextPageToken, "next-page");
  assertEquals(compacted.resultSizeEstimate, 201);
  assertEquals(compacted.messages[0].body, undefined);
  assertEquals(compacted.messages[0].payload, undefined);
  assertEquals(compacted.debug, undefined);
});

Deno.test("maskOldToolOutputs keeps compact GitHub issue metadata and cursor state", () => {
  const messages = [
    { role: "user", content: "check issues" },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call-github-issues",
          toolName: "github__list_issues",
          input: { owner: "veryfront", repo: "veryfront-code", first: 30 },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-github-issues",
          toolName: "github__list_issues",
          output: {
            type: "json",
            value: {
              issues: [
                {
                  id: "I_kwD",
                  number: 42,
                  title: "Audit integration tools",
                  body: "body ".repeat(200),
                  state: "OPEN",
                  url: "https://github.com/veryfront/veryfront-code/issues/42",
                  author: { login: "octocat" },
                  labels: { totalCount: 2, nodes: [{ name: "bug" }] },
                  assignees: { totalCount: 1, nodes: [{ login: "dev" }] },
                  comments: { nodes: [{ body: "large comment" }] },
                },
              ],
              pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
              debug: "internal detail ".repeat(100),
            },
          },
        },
      ],
    },
    { role: "user", content: "summarize the open ones" },
  ] satisfies ProviderModelMessage[];

  const masked = maskOldToolOutputs(messages);
  const toolMessage = masked[2];
  if (toolMessage?.role !== "tool") {
    throw new Error("expected tool message");
  }
  const output = toolMessage.content[0]?.output;
  if (output?.type !== "text") {
    throw new Error("expected compacted text output");
  }
  const compacted = JSON.parse(output.value);

  assertEquals(compacted.issuesCount, 1);
  assertEquals(compacted.issues[0].number, 42);
  assertEquals(compacted.issues[0].title, "Audit integration tools");
  assertEquals(compacted.issues[0].body.length <= 501, true);
  assertEquals(compacted.issues[0].labels, { totalCount: 2 });
  assertEquals(compacted.issues[0].assignees, { totalCount: 1 });
  assertEquals(compacted.pageInfo, { hasNextPage: true, endCursor: "cursor-2" });
  assertEquals(compacted.issues[0].comments, undefined);
  assertEquals(compacted.debug, undefined);
});

Deno.test("maskOldToolOutputs keeps compact GitHub PR labels from REST list results", () => {
  const messages = [
    { role: "user", content: "check prs" },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call-github-prs",
          toolName: "github__list_prs",
          input: { owner: "veryfront", repo: "veryfront-code", state: "open" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-github-prs",
          toolName: "github__list_prs",
          output: {
            type: "json",
            value: {
              pullRequests: [
                {
                  id: 123,
                  node_id: "PR_kwD",
                  number: 2567,
                  title: "Improve tool summaries",
                  body: "body ".repeat(200),
                  state: "open",
                  html_url: "https://github.com/veryfront/veryfront-code/pull/2567",
                  labels: [
                    { id: 1, name: "bug", color: "d73a4a", description: "ignored" },
                    { id: 2, name: "integrations", color: "0e8a16", description: null },
                  ],
                  requested_reviewers: [{ login: "reviewer" }],
                  comments: [{ body: "large comment" }],
                },
              ],
              debug: "internal detail ".repeat(100),
            },
          },
        },
      ],
    },
    { role: "user", content: "summarize the open ones" },
  ] satisfies ProviderModelMessage[];

  const masked = maskOldToolOutputs(messages);
  const toolMessage = masked[2];
  if (toolMessage?.role !== "tool") {
    throw new Error("expected tool message");
  }
  const output = toolMessage.content[0]?.output;
  if (output?.type !== "text") {
    throw new Error("expected compacted text output");
  }
  const compacted = JSON.parse(output.value);

  assertEquals(compacted.pullRequestsCount, 1);
  assertEquals(compacted.pullRequests[0].number, 2567);
  assertEquals(compacted.pullRequests[0].labels, ["bug", "integrations"]);
  assertEquals(compacted.pullRequests[0].requested_reviewers, [{ login: "reviewer" }]);
  assertEquals(compacted.pullRequests[0].comments, undefined);
  assertEquals(compacted.debug, undefined);
});

Deno.test("maskOldToolOutputs keeps compact Confluence search metadata", () => {
  const messages = [
    { role: "user", content: "search docs" },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call-confluence-search",
          toolName: "confluence__search_content",
          input: { cloudId: "cloud-1", cql: "text ~ release" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-confluence-search",
          toolName: "confluence__search_content",
          output: {
            type: "json",
            value: {
              results: [
                {
                  id: "123",
                  type: "page",
                  status: "current",
                  title: "Release process",
                  excerpt: "release ".repeat(100),
                  space: { id: 10, key: "ENG", name: "Engineering", nested: { ignored: true } },
                  version: { number: 7, minorEdit: false, by: { ignored: true } },
                  _links: { webui: "/spaces/ENG/pages/123", base: "https://example.atlassian.net" },
                  body: { storage: { value: "<p>large body</p>" } },
                },
              ],
              size: 1,
              limit: 25,
              start: 0,
              _links: { next: "/wiki/rest/api/content/search?start=25" },
            },
          },
        },
      ],
    },
    { role: "user", content: "which page matters?" },
  ] satisfies ProviderModelMessage[];

  const masked = maskOldToolOutputs(messages);
  const toolMessage = masked[2];
  if (toolMessage?.role !== "tool") {
    throw new Error("expected tool message");
  }
  const output = toolMessage.content[0]?.output;
  if (output?.type !== "text") {
    throw new Error("expected compacted text output");
  }
  const compacted = JSON.parse(output.value);

  assertEquals(compacted.contentCount, 1);
  assertEquals(compacted.content[0].title, "Release process");
  assertEquals(compacted.content[0].excerpt.length <= 301, true);
  assertEquals(compacted.content[0].space, { id: 10, key: "ENG", name: "Engineering" });
  assertEquals(compacted.content[0].version, { number: 7, minorEdit: false });
  assertEquals(compacted.content[0].body, undefined);
  assertEquals(compacted.size, 1);
  assertEquals(compacted.limit, 25);
  assertEquals(compacted.start, 0);
  assertEquals(compacted._links, { next: "/wiki/rest/api/content/search?start=25" });
});

Deno.test("maskOldToolOutputs keeps compact Jira issue fields for search results", () => {
  const messages = [
    { role: "user", content: "search jira" },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call-jira-search",
          toolName: "jira__search_issues",
          input: { cloudId: "cloud-1", jql: "updated >= -30d ORDER BY updated DESC" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-jira-search",
          toolName: "jira__search_issues",
          output: {
            type: "json",
            value: {
              issues: [
                {
                  id: "10001",
                  key: "VF-123",
                  fields: {
                    summary: "Fix integration summaries",
                    created: "2026-06-19T10:00:00.000+0000",
                    updated: "2026-06-19T11:00:00.000+0000",
                    status: { name: "In Progress" },
                    assignee: { displayName: "Dev" },
                  },
                  changelog: { histories: [{ id: "large", detail: "ignored ".repeat(400) }] },
                },
              ],
              nextPageToken: "next-token",
              isLast: false,
              maxResults: 1,
            },
          },
        },
      ],
    },
    { role: "user", content: "what is the newest issue?" },
  ] satisfies ProviderModelMessage[];

  const masked = maskOldToolOutputs(messages);
  const toolMessage = masked[2];
  if (toolMessage?.role !== "tool") {
    throw new Error("expected tool message");
  }
  const output = toolMessage.content[0]?.output;
  if (output?.type !== "text") {
    throw new Error("expected compacted text output");
  }
  const compacted = JSON.parse(output.value);

  assertEquals(compacted.issuesCount, 1);
  assertEquals(compacted.issues[0].id, "10001");
  assertEquals(compacted.issues[0].key, "VF-123");
  assertEquals(compacted.issues[0].fields, {
    summary: "Fix integration summaries",
    created: "2026-06-19T10:00:00.000+0000",
    updated: "2026-06-19T11:00:00.000+0000",
  });
  assertEquals(compacted.issues[0].summary, "Fix integration summaries");
  assertEquals(compacted.issues[0].status, { name: "In Progress" });
  assertEquals(compacted.issues[0].assignee, { displayName: "Dev" });
  assertEquals(compacted.issues[0].created, "2026-06-19T10:00:00.000+0000");
  assertEquals(compacted.issues[0].updated, "2026-06-19T11:00:00.000+0000");
  assertEquals(compacted.issues[0].changelog, undefined);
  assertEquals(compacted.nextPageToken, "next-token");
});

Deno.test("maskOldToolOutputs keeps provider-scoped Outlook email action fields", () => {
  const messages = [
    { role: "user", content: "check outlook" },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call-outlook-list",
          toolName: "outlook__list_emails",
          input: { folderId: "inbox", $top: 25 },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-outlook-list",
          toolName: "outlook__list_emails",
          output: {
            type: "json",
            value: {
              value: [
                {
                  id: "outlook-message-1",
                  conversationId: "outlook-thread-1",
                  sender: {
                    emailAddress: {
                      name: "Planner",
                      address: "noreply@example.com",
                    },
                  },
                  toRecipients: [
                    {
                      emailAddress: {
                        name: "Koji",
                        address: "koji@example.com",
                      },
                    },
                  ],
                  subject: "You have late tasks",
                  receivedDateTime: "2026-05-28T10:00:00Z",
                  bodyPreview: "Preview text ".repeat(40),
                  isRead: false,
                  importance: "normal",
                  hasAttachments: true,
                  body: { contentType: "html", content: "<p>body</p>".repeat(200) },
                },
              ],
              "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skip=10",
              debug: "internal detail ".repeat(100),
            },
          },
        },
      ],
    },
    { role: "user", content: "summarize the first one" },
  ] satisfies ProviderModelMessage[];

  const masked = maskOldToolOutputs(messages);
  const toolMessage = masked[2];
  if (toolMessage?.role !== "tool") {
    throw new Error("expected tool message");
  }
  const output = toolMessage.content[0]?.output;
  if (output?.type !== "text") {
    throw new Error("expected compacted text output");
  }
  const compacted = JSON.parse(output.value);

  assertEquals(compacted.messages[0].id, "outlook-message-1");
  assertEquals(compacted.messages[0].conversationId, "outlook-thread-1");
  assertEquals(compacted.messages[0].sender, {
    name: "Planner",
    address: "noreply@example.com",
  });
  assertEquals(compacted.messages[0].toRecipients, [
    { name: "Koji", address: "koji@example.com" },
  ]);
  assertEquals(compacted.messages[0].isRead, false);
  assertEquals(compacted.messages[0].hasAttachments, true);
  assertEquals(
    compacted["@odata.nextLink"],
    "https://graph.microsoft.com/v1.0/me/messages?$skip=10",
  );
  assertEquals(compacted.messages[0].body, undefined);
  assertEquals(compacted.debug, undefined);
});

Deno.test("maskOldToolOutputs keeps GitHub issue identifiers for follow-up calls", () => {
  const messages = [
    { role: "user", content: "inspect issue" },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call-github-issue",
          toolName: "github__get_issue",
          input: { owner: "veryfront", repo: "veryfront-code", issue_number: 1932 },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-github-issue",
          toolName: "github__get_issue",
          output: {
            type: "json",
            value: {
              id: 3189234567,
              node_id: "I_kwDOExample",
              number: 1932,
              title: "Improve GitHub integration",
              state: "open",
              html_url: "https://github.com/veryfront/veryfront-code/issues/1932",
              user: { login: "octocat", id: 1 },
              created_at: "2026-05-28T10:00:00Z",
              updated_at: "2026-05-29T10:00:00Z",
              body: "large issue body ".repeat(200),
            },
          },
        },
      ],
    },
    { role: "user", content: "comment on it" },
  ] satisfies ProviderModelMessage[];

  const masked = maskOldToolOutputs(messages);
  const toolMessage = masked[2];
  if (toolMessage?.role !== "tool") {
    throw new Error("expected tool message");
  }
  const output = toolMessage.content[0]?.output;
  if (output?.type !== "text") {
    throw new Error("expected compacted text output");
  }
  const compacted = JSON.parse(output.value);

  assertEquals(compacted.issues, [
    {
      id: 3189234567,
      node_id: "I_kwDOExample",
      number: 1932,
      title: "Improve GitHub integration",
      body: compacted.issues[0].body,
      state: "open",
      html_url: "https://github.com/veryfront/veryfront-code/issues/1932",
      user: { login: "octocat", id: 1 },
      created_at: "2026-05-28T10:00:00Z",
      updated_at: "2026-05-29T10:00:00Z",
    },
  ]);
  assertEquals(compacted.issues[0].body.length <= 2001, true);
});

Deno.test("maskOldToolOutputs does not summarize unresearched email-like providers", () => {
  const messages = [
    { role: "user", content: "search mail" },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call-custom-search",
          toolName: "custom__search_emails",
          input: { q: "invoice" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-custom-search",
          toolName: "custom__search_emails",
          output: {
            type: "json",
            value: {
              messages: [{ id: "custom-1", body: "body ".repeat(200) }],
            },
          },
        },
      ],
    },
    { role: "user", content: "continue" },
  ] satisfies ProviderModelMessage[];

  const masked = maskOldToolOutputs(messages);

  assertStringIncludes(JSON.stringify(masked[2]), "[custom__search_emails output omitted");
});

Deno.test("enforceTokenBudget compresses the oldest turn before dropping later turns", () => {
  const messages = [
    { role: "user" as const, content: "old request ".repeat(100) },
    { role: "assistant" as const, content: "old answer ".repeat(100) },
    { role: "user" as const, content: "middle request ".repeat(5) },
    { role: "assistant" as const, content: "middle answer ".repeat(5) },
    { role: "user" as const, content: "latest request ".repeat(5) },
    { role: "assistant" as const, content: "latest answer ".repeat(5) },
  ];

  const totalTokens = messages.reduce((sum, message) => sum + estimateTokens(message.content), 0);
  const compacted = enforceTokenBudget(messages, totalTokens - 1);

  assertMatch(String(compacted[0]!.content), /^\[Compressed:/);
  assertEquals(compacted[1], {
    role: "assistant",
    content: "Acknowledged.",
  });
  assertEquals(compacted.slice(-2), messages.slice(-2));
});

Deno.test("enforceTokenBudget can still drop the oldest compressed turn when the budget remains too small", () => {
  const messages = [
    { role: "user" as const, content: "turn one ".repeat(120) },
    { role: "assistant" as const, content: "answer one ".repeat(120) },
    { role: "user" as const, content: "turn two ".repeat(120) },
    { role: "assistant" as const, content: "answer two ".repeat(120) },
    { role: "user" as const, content: "turn three ".repeat(120) },
    { role: "assistant" as const, content: "answer three ".repeat(120) },
    { role: "user" as const, content: "turn four ".repeat(120) },
    { role: "assistant" as const, content: "answer four ".repeat(120) },
  ];

  const compacted = enforceTokenBudget(messages, 120);

  assertEquals(compacted.length >= 4, true);
  assertMatch(String(compacted[0]!.content), /^\[Compressed: turn three/);
  assertEquals(compacted.slice(-2), messages.slice(-2));
});

Deno.test("compressTurn emits a two-message summary shell", () => {
  const messages = [
    { role: "user" as const, content: "please do something important" },
    {
      role: "assistant" as const,
      content: [
        { type: "tool-call" as const, toolCallId: "tool-1", toolName: "web_search", input: {} },
        { type: "text" as const, text: "Here is the final answer." },
      ],
    },
  ];

  const compressed = compressTurn(messages, 0, 1);
  assertEquals(
    String(compressed[0]!.content),
    "[Compressed: please do something important → used web_search → Here is the final answer.]",
    "the compressed turn must retain the tools used and the assistant conclusion",
  );
  assertEquals(compressed[1], {
    role: "assistant",
    content: "Acknowledged.",
  });
});

Deno.test("stripPendingToolParts removes stale assistant tool calls before model conversion", () => {
  const messages = [
    assistantReplayMessage([
      textReplayPart("Let me ask one thing."),
      dynamicToolReplayPart("tool-form", "form_input", { title: "Intake" }),
    ]),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "assistant-1",
      role: "assistant",
      parts: [{ type: "text", text: "Let me ask one thing." }],
    },
  ]);
});

Deno.test("stripPendingToolParts keeps transient assistant tool calls that have replayed results", () => {
  const messages = [
    assistantReplayMessage([
      textReplayPart("I will inspect the branch."),
      dynamicToolReplayPart("tool-completed-later", "github__get_pr_diff", GITHUB_PR_DIFF_INPUT),
      rawToolCallReplayPart(
        "raw-completed-later",
        "github__list_prs",
        GITHUB_LIST_PRS_INPUT,
        "input-streaming",
      ),
      dynamicToolReplayPart("tool-unresolved", "github__get_issue", { number: 12 }, "pending"),
      dynamicToolReplayPart(
        "approval-completed-later",
        "form_input",
        { title: "Approve?" },
        "approval-requested",
      ),
      dynamicToolReplayPart(
        "approval-unresolved",
        "form_input",
        { title: "Approve again?" },
        "approval-responded",
      ),
      dynamicToolReplayPart(
        "call-only-completed",
        "github__get_issue",
        { number: 14 },
        "streaming",
      ),
    ]),
    toolReplayMessage([
      rawToolResultReplayPart(
        "tool-completed-later",
        { files: ["src/chat/conversation.ts"] },
        "github__get_pr_diff",
      ),
      rawToolResultReplayPart(
        "raw-completed-later",
        { data: [{ number: 3092 }] },
        "github__list_prs",
      ),
      rawToolResultReplayPart("approval-completed-later", { submitted: true }, "form_input"),
    ]),
    assistantReplayMessage([
      dynamicToolReplayPart(
        "call-only-completed",
        "github__get_issue",
        { number: 14 },
        "completed",
      ),
    ], "assistant-call-only-completed"),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        { type: "text", text: "I will inspect the branch." },
        {
          type: "dynamic-tool",
          toolName: "github__get_pr_diff",
          toolCallId: "tool-completed-later",
          state: "input-available",
          input: { owner: "veryfront", repo: "veryfront-code", pull_number: 3092 },
        },
        {
          type: "tool_call",
          id: "raw-completed-later",
          name: "github__list_prs",
          state: "input-streaming",
          input: { owner: "veryfront", repo: "veryfront-code" },
        },
        {
          type: "dynamic-tool",
          toolName: "form_input",
          toolCallId: "approval-completed-later",
          state: "approval-requested",
          input: { title: "Approve?" },
        },
      ],
    },
    {
      id: "assistant-1:tool",
      role: "tool",
      parts: [
        {
          type: "tool_result",
          tool_call_id: "tool-completed-later",
          tool_name: "github__get_pr_diff",
          output: { files: ["src/chat/conversation.ts"] },
        },
        {
          type: "tool_result",
          tool_call_id: "raw-completed-later",
          tool_name: "github__list_prs",
          output: { data: [{ number: 3092 }] },
        },
        {
          type: "tool_result",
          tool_call_id: "approval-completed-later",
          tool_name: "form_input",
          output: { submitted: true },
        },
      ],
    },
    {
      id: "assistant-call-only-completed",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "github__get_issue",
          toolCallId: "call-only-completed",
          state: "completed",
          input: { number: 14 },
        },
      ],
    },
  ]);
});

Deno.test("stripPendingToolParts does not keep an earlier duplicate transient call", () => {
  const messages = [
    assistantReplayMessage([
      dynamicToolReplayPart("duplicate-call", "github__get_pr_diff", { pull_number: 1 }),
    ]),
    userReplayMessage("continue with a different PR", "user-2"),
    assistantReplayMessage([
      dynamicToolReplayPart(
        "duplicate-call",
        "github__get_pr_diff",
        { pull_number: 2 },
        "output-available",
        {
          files: ["new.ts"],
        },
      ),
    ], "assistant-2"),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "user-2",
      role: "user",
      parts: [{ type: "text", text: "continue with a different PR" }],
    },
    {
      id: "assistant-2",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "github__get_pr_diff",
          toolCallId: "duplicate-call",
          state: "output-available",
          input: { pull_number: 2 },
          output: { files: ["new.ts"] },
        },
      ],
    },
  ]);
});

Deno.test("stripPendingToolParts keeps only the nearest duplicate transient call before a result", () => {
  const messages = [
    assistantReplayMessage([
      dynamicToolReplayPart("duplicate-call", "github__get_pr_diff", { pull_number: 1 }),
      dynamicToolReplayPart("duplicate-call", "github__get_pr_diff", { pull_number: 2 }),
    ]),
    toolReplayMessage([rawToolResultReplayPart("duplicate-call", { files: ["new.ts"] })]),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "github__get_pr_diff",
          toolCallId: "duplicate-call",
          state: "input-available",
          input: { pull_number: 2 },
        },
      ],
    },
    {
      id: "assistant-1:tool",
      role: "tool",
      parts: [
        {
          type: "tool_result",
          tool_call_id: "duplicate-call",
          output: { files: ["new.ts"] },
        },
      ],
    },
  ]);
});

Deno.test("stripPendingToolParts removes completed duplicate calls superseded by replay results", () => {
  const messages = [
    assistantReplayMessage([
      dynamicToolReplayPart(
        "duplicate-call",
        "github__get_pr_diff",
        { pull_number: 1 },
        "output-available",
        { files: ["old.ts"] },
      ),
      dynamicToolReplayPart("duplicate-call", "github__get_pr_diff", { pull_number: 2 }),
    ]),
    toolReplayMessage([rawToolResultReplayPart("duplicate-call", { files: ["new.ts"] })]),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "github__get_pr_diff",
          toolCallId: "duplicate-call",
          state: "input-available",
          input: { pull_number: 2 },
        },
      ],
    },
    {
      id: "assistant-1:tool",
      role: "tool",
      parts: [
        {
          type: "tool_result",
          tool_call_id: "duplicate-call",
          output: { files: ["new.ts"] },
        },
      ],
    },
  ]);
});

Deno.test("stripPendingToolParts removes earlier duplicate self-contained results", () => {
  const messages = [
    assistantReplayMessage([
      dynamicToolReplayPart(
        "duplicate-call",
        "github__get_pr_diff",
        { pull_number: 1 },
        "output-available",
        { files: ["old.ts"] },
      ),
      dynamicToolReplayPart(
        "duplicate-call",
        "github__get_pr_diff",
        { pull_number: 2 },
        "output-available",
        { files: ["new.ts"] },
      ),
    ]),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "github__get_pr_diff",
          toolCallId: "duplicate-call",
          state: "output-available",
          input: { pull_number: 2 },
          output: { files: ["new.ts"] },
        },
      ],
    },
  ]);
});

Deno.test("stripPendingToolParts removes split duplicate call/results superseded by later results", () => {
  const messages = [
    assistantReplayMessage([
      dynamicToolReplayPart("duplicate-call", "github__get_pr_diff", { pull_number: 1 }),
    ], "assistant-1"),
    toolReplayMessage([rawToolResultReplayPart("duplicate-call", { files: ["old.ts"] })]),
    assistantReplayMessage([
      dynamicToolReplayPart("duplicate-call", "github__get_pr_diff", { pull_number: 2 }),
    ], "assistant-2"),
    toolReplayMessage([
      rawToolResultReplayPart("duplicate-call", { files: ["new.ts"] }),
    ], "assistant-2:tool"),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "assistant-2",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "github__get_pr_diff",
          toolCallId: "duplicate-call",
          state: "input-available",
          input: { pull_number: 2 },
        },
      ],
    },
    {
      id: "assistant-2:tool",
      role: "tool",
      parts: [
        {
          type: "tool_result",
          tool_call_id: "duplicate-call",
          output: { files: ["new.ts"] },
        },
      ],
    },
  ]);
});

Deno.test("stripPendingToolParts rejects name-mismatched replay results", () => {
  const messages = [
    assistantReplayMessage([
      dynamicToolReplayPart("tool-1", "github__get_pr_diff", { pull_number: 1 }),
    ]),
    toolReplayMessage([rawToolResultReplayPart("tool-1", { data: [] }, "github__list_prs")]),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "assistant-1:tool",
      role: "tool",
      parts: [
        {
          type: "tool_result",
          tool_call_id: "tool-1",
          tool_name: "github__list_prs",
          output: { data: [] },
        },
      ],
    },
  ]);
});

Deno.test("stripPendingToolParts keeps same-message transient calls with text before results", () => {
  const messages = [
    assistantReplayMessage([
      rawToolCallReplayPart("raw-completed-inline", "github__list_prs", GITHUB_LIST_PRS_INPUT),
      textReplayPart("I will summarize this after the result."),
      rawToolResultReplayPart("raw-completed-inline", { data: [{ number: 3092 }] }),
    ]),
  ];

  assertEquals(stripReplayMessages(messages), messages);
});

Deno.test("stripPendingToolParts keeps transient calls matched by normalized role:tool results", () => {
  const messages = [
    assistantReplayMessage([
      dynamicToolReplayPart("normalized-completed", "github__get_pr_diff", GITHUB_PR_DIFF_INPUT),
    ]),
    toolReplayMessage([
      dynamicToolReplayPart(
        "normalized-completed",
        "github__get_pr_diff",
        GITHUB_PR_DIFF_INPUT,
        "output-available",
        { files: ["src/chat/conversation.ts"] },
      ),
    ]),
  ];

  assertEquals(stripReplayMessages(messages), messages);
});

Deno.test("stripPendingToolParts does not preserve transient calls from inconvertible replay pairs", () => {
  const nonConvertibleResultRoles = ["user", "system"] as const;
  const hyphenatedResultMessages = [
    {
      id: "assistant-1",
      role: "assistant" as const,
      parts: [
        {
          type: "dynamic-tool" as const,
          toolName: "github__get_issue",
          toolCallId: "ignored-hyphenated-result",
          state: "input-available" as const,
          input: { number: 42 },
        },
      ],
    },
    {
      id: "assistant-1:tool",
      role: "tool" as const,
      parts: [
        {
          type: "tool-result" as const,
          toolCallId: "ignored-hyphenated-result",
          toolName: "github__get_issue",
          output: { type: "json" as const, value: { issue: 42 } },
        },
      ],
    },
  ];

  for (const role of nonConvertibleResultRoles) {
    const messages = [
      assistantReplayMessage([
        dynamicToolReplayPart(`invalid-${role}-result`, "github__get_issue", { number: 42 }),
      ]),
      {
        id: `assistant-1:${role}`,
        role,
        parts: [
          rawToolResultReplayPart(`invalid-${role}-result`, { issue: 42 }, "github__get_issue"),
        ],
      },
    ];

    assertEquals(stripReplayMessages(messages), [messages[1]]);
  }

  assertEquals(
    stripPendingToolParts(hyphenatedResultMessages as unknown as ChatUiMessage[]) as unknown,
    [
      hyphenatedResultMessages[1],
    ],
  );
});

Deno.test("stripPendingToolParts does not keep prior-message calls after visible continuation", () => {
  const messages = [
    assistantReplayMessage([
      rawToolCallReplayPart("first-call", "github__get_pr_diff", { pull_number: 1 }),
      rawToolCallReplayPart("second-call", "github__list_prs", { state: "open" }),
    ]),
    assistantReplayMessage([
      rawToolResultReplayPart("first-call", { files: ["one.ts"] }),
      textReplayPart("This text starts a continuation."),
      rawToolResultReplayPart("second-call", { data: [{ number: 3092 }] }),
    ], "assistant-2"),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool_call",
          id: "first-call",
          name: "github__get_pr_diff",
          state: "pending",
          input: { pull_number: 1 },
        },
      ],
    },
    messages[1],
  ]);
});

Deno.test("stripPendingToolParts treats whitespace text as provider-visible", () => {
  const messages = [
    assistantReplayMessage([
      rawToolCallReplayPart("first-call", "github__get_pr_diff", { pull_number: 1 }),
    ]),
    assistantReplayMessage([textReplayPart(" \n")], "assistant-whitespace"),
    toolReplayMessage([
      rawToolResultReplayPart("first-call", { files: ["one.ts"] }),
    ]),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "assistant-whitespace",
      role: "assistant",
      parts: [{ type: "text", text: " \n" }],
    },
    {
      id: "assistant-1:tool",
      role: "tool",
      parts: [
        {
          type: "tool_result",
          tool_call_id: "first-call",
          output: { files: ["one.ts"] },
        },
      ],
    },
  ]);
});

Deno.test("stripPendingToolParts treats empty text as provider-invisible", () => {
  const messages = [
    assistantReplayMessage([
      rawToolCallReplayPart("first-call", "github__get_pr_diff", { pull_number: 1 }),
    ]),
    assistantReplayMessage([textReplayPart("")], "assistant-empty-text"),
    toolReplayMessage([
      rawToolResultReplayPart("first-call", { files: ["one.ts"] }),
    ]),
  ];

  assertEquals(stripReplayMessages(messages), messages);
});

Deno.test("stripPendingToolParts treats tool-role text as provider-invisible", () => {
  const messages = [
    assistantReplayMessage([
      rawToolCallReplayPart("first-call", "github__get_pr_diff", { pull_number: 1 }),
    ]),
    toolReplayMessage([textReplayPart("diagnostic text")], "tool-note"),
    toolReplayMessage([
      rawToolResultReplayPart("first-call", { files: ["one.ts"] }),
    ]),
  ];

  assertEquals(stripReplayMessages(messages), messages);
});

Deno.test("stripPendingToolParts does not keep prior-message calls after a new call batch starts", () => {
  const messages = [
    assistantReplayMessage([
      rawToolCallReplayPart("first-call", "github__get_pr_diff", { pull_number: 1 }),
      rawToolCallReplayPart("second-call", "github__list_prs", { state: "open" }),
    ]),
    assistantReplayMessage([
      rawToolResultReplayPart("first-call", { files: ["one.ts"] }),
      rawToolCallReplayPart("third-call", "github__get_issue", { number: 42 }),
      rawToolResultReplayPart("second-call", { data: [{ number: 3092 }] }),
      rawToolResultReplayPart("third-call", { issue: 42 }),
    ], "assistant-2"),
  ];

  assertEquals(stripReplayMessages(messages), [
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool_call",
          id: "first-call",
          name: "github__get_pr_diff",
          state: "pending",
          input: { pull_number: 1 },
        },
      ],
    },
    {
      id: "assistant-2",
      role: "assistant",
      parts: [
        {
          type: "tool_result",
          tool_call_id: "first-call",
          output: { files: ["one.ts"] },
        },
        {
          type: "tool_call",
          id: "third-call",
          name: "github__get_issue",
          state: "pending",
          input: { number: 42 },
        },
        {
          type: "tool_result",
          tool_call_id: "second-call",
          output: { data: [{ number: 3092 }] },
        },
        {
          type: "tool_result",
          tool_call_id: "third-call",
          output: { issue: 42 },
        },
      ],
    },
  ]);
});

Deno.test("rewriteUnsupportedFilePartsAsAnnotations converts non-model-native files into text annotations", () => {
  const messages = [
    {
      id: "user-1",
      role: "user" as const,
      parts: [
        { type: "text" as const, text: "Read this data." },
        {
          type: "file" as const,
          mediaType: "application/zip",
          filename: "archive.zip",
          uploadId: "upload-zip",
          uploadPath: "uploads/archive.zip",
          url: "https://files.example.com/archive.zip",
        },
        {
          type: "file" as const,
          mediaType: "image/jpeg",
          filename: "shot.jpg",
          url: "https://files.example.com/shot.jpg",
        },
        {
          type: "file" as const,
          mediaType: "application/pdf",
          filename: "report.pdf",
          url: "https://files.example.com/report.pdf",
        },
      ],
    },
  ];

  assertEquals(
    rewriteUnsupportedFilePartsAsAnnotations(messages)[0]!.parts,
    [
      {
        type: "text",
        text: "Read this data.\n\n<uploaded_files>\n" +
          '<file name="archive.zip" upload_id="upload-zip" path="uploads/archive.zip" ' +
          'url="https://files.example.com/archive.zip" type="application/zip" />\n' +
          "</uploaded_files>",
      },
      {
        type: "file",
        mediaType: "image/jpeg",
        filename: "shot.jpg",
        url: "https://files.example.com/shot.jpg",
      },
      {
        type: "file",
        mediaType: "application/pdf",
        filename: "report.pdf",
        url: "https://files.example.com/report.pdf",
      },
    ],
    "model-native attachments must stay inline while only unsupported files become annotations",
  );
});

Deno.test("rewriteUnsupportedFilePartsAsAnnotations annotates a message that carries no text part", () => {
  const messages = [
    {
      id: "user-1",
      role: "user" as const,
      parts: [
        {
          type: "file" as const,
          mediaType: "application/zip",
          filename: "archive.zip",
          uploadId: "upload-zip",
          uploadPath: "uploads/archive.zip",
          url: "https://files.example.com/archive.zip",
        },
      ],
    },
  ];

  assertEquals(
    rewriteUnsupportedFilePartsAsAnnotations(messages)[0]!.parts,
    [
      {
        type: "text",
        text: "<uploaded_files>\n" +
          '<file name="archive.zip" upload_id="upload-zip" path="uploads/archive.zip" ' +
          'url="https://files.example.com/archive.zip" type="application/zip" />\n' +
          "</uploaded_files>",
      },
    ],
    "a file-only message must still reference its attachment in a new text part",
  );
});

Deno.test("prepareProviderModelMessagesFromUiMessages normalizes UI history into provider-safe tool order", () => {
  const prepared = prepareProviderModelMessagesFromUiMessages([
    {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Inspect rollout state." }],
    },
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "search_files",
          toolCallId: "tool-1",
          state: "output-available",
          input: { query: "rollout" },
          output: { matches: 2 },
        },
      ],
    },
  ]);

  assertEquals(prepared, [
    {
      role: "user",
      content: [{ type: "text", text: "Inspect rollout state." }],
    },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "search_files",
          input: { query: "rollout" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "tool-1",
          toolName: "search_files",
          output: {
            type: "json",
            value: { matches: 2 },
          },
        },
      ],
    },
  ]);
});

Deno.test("prepareProviderModelMessagesFromUiMessages preserves replay across empty assistant text", () => {
  const prepared = prepareProviderModelMessagesFromUiMessages([
    assistantReplayMessage([
      rawToolCallReplayPart("tool-1", "github__get_pr_diff", { pull_number: 3092 }),
    ]),
    assistantReplayMessage([textReplayPart("")], "assistant-empty-text"),
    toolReplayMessage([
      rawToolResultReplayPart("tool-1", { files: ["src/chat/conversation.ts"] }),
    ]),
  ] as unknown as ChatUiMessage[]);

  assertEquals(prepared, [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "github__get_pr_diff",
          input: { pull_number: 3092 },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "tool-1",
          toolName: "github__get_pr_diff",
          output: {
            type: "json",
            value: { files: ["src/chat/conversation.ts"] },
          },
        },
      ],
    },
  ]);
});

Deno.test("prepareProviderModelMessagesFromUiMessages retains the preceding turn's file read for a follow-up edit", () => {
  const fileBodyMarker = "PRECEDING_FILE_READ_BODY_MARKER";
  const fileBody = `${fileBodyMarker}\n${"export const value = 1;\n".repeat(40)}`;
  const prepared = prepareProviderModelMessagesFromUiMessages([
    {
      id: "user-read",
      role: "user",
      parts: [{ type: "text", text: "Review src/app.ts and suggest an optimization." }],
    },
    {
      id: "assistant-read",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "get_file",
          toolCallId: "tool-read-app",
          state: "output-available",
          input: { path: "src/app.ts" },
          output: {
            path: "src/app.ts",
            content: fileBody,
            checksum: "checksum-app-v1",
            version_id: "version-app-v1",
          },
        },
        {
          type: "text",
          text: "I would simplify the exported value without changing the module interface.",
        },
      ],
    },
    {
      id: "user-edit",
      role: "user",
      parts: [{ type: "text", text: "Apply that optimization to the project file." }],
    },
  ]);

  const serialized = JSON.stringify(prepared);
  assertStringIncludes(serialized, fileBodyMarker);
  assertStringIncludes(serialized, "checksum-app-v1");
  assertStringIncludes(serialized, "version-app-v1");
  assertEquals(serialized.includes("[File read: src/app.ts"), false);
});

Deno.test("prepareProviderModelMessagesFromUiMessages prefers completed tool output over superseded stopped errors", () => {
  const prepared = prepareProviderModelMessagesFromUiMessages([
    {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Search my notes." }],
    },
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "notion__search_notion",
          toolCallId: "toolu_01Search",
          input: { query: "research notes" },
          state: "output-error",
          providerExecuted: true,
          renderMode: "tool_call",
          errorText: "Stopped by user",
        } as unknown as ChatUiMessage["parts"][number],
        {
          type: "dynamic-tool",
          toolName: "notion__search_notion",
          toolCallId: "toolu_01Search",
          input: { query: "research notes" },
          state: "output-available",
          providerExecuted: true,
          renderMode: "tool_result",
          output: { data: [] },
        } as unknown as ChatUiMessage["parts"][number],
      ],
    },
    {
      id: "user-2",
      role: "user",
      parts: [{ type: "text", text: "Create a template I can use." }],
    },
  ]);

  assertEquals(prepared, [
    {
      role: "user",
      content: [{ type: "text", text: "Search my notes." }],
    },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "toolu_01Search",
          toolName: "notion__search_notion",
          input: { query: "research notes" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "toolu_01Search",
          toolName: "notion__search_notion",
          output: {
            type: "json",
            value: { data: [] },
          },
        },
      ],
    },
    {
      role: "user",
      content: [{ type: "text", text: "Create a template I can use." }],
    },
  ]);
});

for (const toolName of ["invoke_agent", "veryfront__invoke_agent"]) {
  for (const writeToolName of ["update_file", "veryfront__update_file"]) {
    Deno.test(`prepareProviderModelMessagesFromUiMessages compacts large historical write and child-agent inputs (${toolName}, ${writeToolName})`, () => {
      const childPromptMarker = "CHILD_PROMPT_MARKER";
      const fileBodyMarker = "GENERATED_FILE_BODY_MARKER";
      const prepared = prepareProviderModelMessagesFromUiMessages([
        {
          id: "user-1",
          role: "user",
          parts: [{ type: "text", text: "Build a graph viewer." }],
        },
        {
          id: "assistant-1",
          role: "assistant",
          parts: [
            {
              type: "dynamic-tool",
              toolName,
              toolCallId: "tool-invoke",
              input: {
                agent_id: "codegen",
                model: "sonnet",
                description: "Build WebGL graph renderer",
                tools: ["create_file", "update_file", "get_file"],
                max_steps: 30,
                prompt: `${childPromptMarker}:${"child prompt ".repeat(4000)}`,
              },
              state: "output-available",
              output: {
                error: "Chat stream idle timeout after 120000ms during response_pending",
              },
            },
            {
              type: "dynamic-tool",
              toolName: writeToolName,
              toolCallId: "tool-update",
              input: {
                path: "components/GraphViewer.tsx",
                content: `${fileBodyMarker}:${"const x = 1;\n".repeat(3000)}`,
              },
              state: "output-available",
              output: { ok: true },
            },
          ],
        },
        {
          id: "user-2",
          role: "user",
          parts: [{ type: "text", text: "Make each node draggable." }],
        },
      ]);

      const serialized = JSON.stringify(prepared);
      assertEquals(serialized.includes(childPromptMarker), false);
      assertEquals(serialized.includes(fileBodyMarker), false);
      assertStringIncludes(serialized, "historical_tool_input_summary");
      assertStringIncludes(serialized, "Build WebGL graph renderer");
      assertStringIncludes(serialized, "components/GraphViewer.tsx");
      assertStringIncludes(serialized, "originalInputChars");
      assertStringIncludes(serialized, "originalInputHash");
    });
  }
}

Deno.test("prepareProviderModelMessagesFromUiMessages compacts custom tools through retention policy", () => {
  const customMarker = "RENDER_CANVAS_SOURCE_MARKER";
  const diagnostics: HistoricalToolInputCompactionDiagnostic[] = [];
  const prepared = prepareProviderModelMessagesFromUiMessages(
    [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Render the canvas." }],
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{
          type: "dynamic-tool",
          toolName: "render_canvas",
          toolCallId: "tool-render",
          input: {
            targetPath: "components/Canvas.tsx",
            source: `${customMarker}:${"const node = 1;\n".repeat(3000)}`,
          },
          state: "output-available",
          output: { ok: true },
        }],
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Now make it interactive." }],
      },
    ],
    {
      historicalToolInputRetention: {
        diagnostics,
        resolvePolicy: (toolName) =>
          toolName === "render_canvas"
            ? {
              compactCompletedInput: true,
              compactAfterChars: 100,
              retainInputFields: [{ inputName: "targetPath", outputName: "path" }],
            }
            : undefined,
      },
    },
  );

  const serialized = JSON.stringify(prepared);
  assertEquals(serialized.includes(customMarker), false);
  assertStringIncludes(serialized, "historical_tool_input_summary");
  assertStringIncludes(serialized, "components/Canvas.tsx");
  assertEquals(diagnostics.length, 1);
  assertEquals((diagnostics[0] as { toolName?: string }).toolName, "render_canvas");
  assertEquals((diagnostics[0] as { toolCallId?: string }).toolCallId, "tool-render");
  assert((diagnostics[0] as { originalInputChars?: number }).originalInputChars! > 1_000);
  assert((diagnostics[0] as { retainedInputChars?: number }).retainedInputChars! < 1_000);
});

Deno.test("prepareProviderModelMessagesFromUiMessages preserves checkpointed provider-owned tool history during historical compaction", () => {
  const inputMarker = "CHECKPOINTED_PROVIDER_TOOL_INPUT_MARKER";
  const outputMarker = "CHECKPOINTED_PROVIDER_TOOL_OUTPUT_MARKER";
  const prepared = prepareProviderModelMessagesFromUiMessages(
    [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Patch the file." }],
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{
          type: "dynamic-tool",
          toolName: "update_file",
          toolCallId: "tool-update",
          input: {
            path: "components/Checkpointed.tsx",
            content: `${inputMarker}:${"const value = 1;\n".repeat(3000)}`,
          },
          state: "output-available",
          providerExecuted: true,
          output: {
            ok: true,
            content: `${outputMarker}:${"patched output ".repeat(3000)}`,
          },
        }],
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Continue from that patch." }],
      },
    ],
    {
      providerOwnedToolNames: ["update_file"],
      preserveProviderOwnedToolSourceMessageIds: ["assistant-1"],
    },
  );

  const serialized = JSON.stringify(prepared);
  assertStringIncludes(serialized, inputMarker);
  assertStringIncludes(serialized, outputMarker);
  assertEquals(serialized.includes("historical_tool_input_summary"), false);
  assertEquals(serialized.includes("[update_file output omitted"), false);
});

Deno.test("compactHistoricalUiMessageToolInputs does not treat raw completed tool calls as results", () => {
  const inputMarker = "RAW_COMPLETED_CALL_IS_NOT_A_RESULT";
  const compacted = compactHistoricalUiMessageToolInputs([
    {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Update the file." }],
    },
    {
      id: "assistant-1",
      role: "assistant",
      parts: [{
        type: "dynamic-tool",
        toolName: "update_file",
        toolCallId: "tool-raw-completed-only",
        input: {
          path: "components/GraphViewer.tsx",
          content: `${inputMarker}:${"pending body ".repeat(3000)}`,
        },
        state: "input-available",
      }],
    },
    {
      id: "assistant-2",
      role: "assistant",
      parts: [
        rawToolCallReplayPart(
          "tool-raw-completed-only",
          "update_file",
          { path: "components/GraphViewer.tsx" },
          "completed",
        ),
      ],
    },
    {
      id: "user-2",
      role: "user",
      parts: [{ type: "text", text: "Continue." }],
    },
  ] as ChatUiMessage[]);

  const serialized = JSON.stringify(compacted);
  assertStringIncludes(serialized, inputMarker);
  assertEquals(serialized.includes("historical_tool_input_summary"), false);
});

Deno.test("compactForStep compacts old tool inputs while preserving latest-turn tool inputs", () => {
  const oldFileBodyMarker = "OLD_FILE_BODY_MARKER";
  const latestFileBodyMarker = "LATEST_FILE_BODY_MARKER";
  const messages = [
    { role: "user", content: "Create the file." },
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "tool-old-update",
        toolName: "update_file",
        input: {
          path: "components/GraphViewer.tsx",
          content: `${oldFileBodyMarker}:${"old body ".repeat(3000)}`,
        },
      }],
    },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "tool-old-update",
        toolName: "update_file",
        output: { type: "json", value: { ok: true } },
      }],
    },
    { role: "user", content: "Patch the current turn." },
    {
      role: "assistant",
      content: [{
        type: "tool-call",
        toolCallId: "tool-latest-update",
        toolName: "update_file",
        input: {
          path: "components/GraphViewer.tsx",
          content: `${latestFileBodyMarker}:${"new body ".repeat(3000)}`,
        },
      }],
    },
    {
      role: "tool",
      content: [{
        type: "tool-result",
        toolCallId: "tool-latest-update",
        toolName: "update_file",
        output: { type: "json", value: { ok: true } },
      }],
    },
  ] satisfies ProviderModelMessage[];

  const compacted = compactForStep(messages);
  const serialized = JSON.stringify(compacted);

  assertEquals(serialized.includes(oldFileBodyMarker), false);
  assertEquals(serialized.includes(latestFileBodyMarker), true);
  assertStringIncludes(serialized, "historical_tool_input_summary");
});

Deno.test("prepareProviderModelMessagesFromUiMessages omits provider-owned tool history", () => {
  const prepared = prepareProviderModelMessagesFromUiMessages(
    [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Explain Swedish tax residency." }],
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "web_search",
            toolCallId: "toolu_web_search",
            input: { query: "site:skatteverket.se tax residency" },
            state: "output-available",
            providerExecuted: true,
            output: null,
          },
          {
            type: "text",
            text: "Unlimited tax liability is based on Chapter 3 of the Income Tax Act.",
          },
        ],
      },
      {
        id: "tool-1",
        role: "tool",
        parts: [
          {
            type: "tool_result",
            tool_call_id: "toolu_web_search",
            tool_name: "web_search",
            output: null,
          } as unknown as ChatUiMessage["parts"][number],
        ],
      },
      {
        id: "user-2",
        role: "user",
        parts: [{ type: "text", text: "Cite the official source." }],
      },
    ],
    { providerOwnedToolNames: ["web_search"] },
  );

  assertEquals(prepared, [
    {
      role: "user",
      content: [{ type: "text", text: "Explain Swedish tax residency." }],
    },
    {
      role: "assistant",
      content: [{
        type: "text",
        text: "Unlimited tax liability is based on Chapter 3 of the Income Tax Act.",
      }],
    },
    {
      role: "user",
      content: [{ type: "text", text: "Cite the official source." }],
    },
  ]);
});

Deno.test("rewriteUnsupportedFilePartsAsAnnotations keeps inline data files for the provider to send or reject", () => {
  const inline = {
    type: "file" as const,
    mediaType: "audio/mpeg",
    filename: "memo.mp3",
    url: "data:audio/mpeg;base64,SUQz",
  };
  const mixedCasePdf = {
    type: "file" as const,
    mediaType: "Application/PDF",
    filename: "report.pdf",
    url: "https://files.example.com/report.pdf",
  };
  const messages = [{ id: "user-1", role: "user" as const, parts: [inline, mixedCasePdf] }];

  assertEquals(
    rewriteUnsupportedFilePartsAsAnnotations(messages)[0]!.parts,
    [inline, mixedCasePdf],
    "inline data has no upload a tool could read, so it must not become base64 prompt text",
  );
});

Deno.test("prepareProviderModelMessagesFromUiMessages keeps an inline file's data URL matching its normalized MIME type", () => {
  const url = "data:application/json;base64,e30=";
  const prepared = prepareProviderModelMessagesFromUiMessages([{
    id: "user-1",
    role: "user",
    parts: [{ type: "file", mediaType: "application/json", filename: "data.json", url }],
  }]);

  const content = prepared[0]!.content;
  assertEquals(
    Array.isArray(content) ? content.find((part) => part.type === "file") : undefined,
    {
      type: "file",
      mediaType: "text/plain",
      filename: "data.json",
      data: "data:text/plain;base64,e30=",
      url: "data:text/plain;base64,e30=",
    },
  );
});

describe("recent tool resource results", () => {
  it("retains a created resource for follow-up mutation", () => {
    const identities: Record<string, string | number>[] = [
      { id: "created-event-id" },
      { id: 123 },
      { issueId: 456 },
      { id: 0 },
      { ID: "upper-id" },
      { sandboxID: "sandbox-id" },
      { InvoiceID: "invoice-id" },
      { inputRequestId: "input-request-resource" },
      { documentId: "created-document-id" },
      { spreadsheetId: "created-sheet-id" },
    ];
    for (const identity of identities) {
      const resource = { ...identity, description: "resource detail ".repeat(75) };
      const messages: ProviderModelMessage[] = [
        { role: "user", content: "Create a disposable resource" },
        {
          role: "assistant",
          content: [{
            type: "tool-call",
            toolCallId: "create",
            toolName: "integration__create",
            input: {},
          }],
        },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: "create",
            toolName: "integration__create",
            output: { type: "json", value: resource },
          }],
        },
        { role: "user", content: "Update that resource" },
      ];
      assertEquals(maskOldToolOutputs(messages)[2], messages[2]);
      assertStringIncludes(
        JSON.stringify(
          maskOldToolOutputs([...messages, { role: "assistant", content: "done" }, {
            role: "user",
            content: "Unrelated",
          }])[2],
        ),
        "output omitted",
      );
      const oversized = structuredClone(messages);
      const tool = oversized[2];
      if (tool?.role !== "tool") throw new Error("expected result");
      tool.content[0]!.output = {
        type: "json",
        value: { ...identity, description: "x".repeat(5000) },
      };
      assertStringIncludes(JSON.stringify(maskOldToolOutputs(oversized)[2]), "output omitted");
    }
  });

  it("retains direct resource arrays and masks oversized original text", () => {
    const resource = { id: "folder-1", description: "x".repeat(1000) };
    const cases: [ChatToolResultPart["output"], boolean][] = [
      [{ type: "json", value: [resource] }, true],
      [{ type: "text", value: JSON.stringify([resource]) }, true],
      [{ type: "text", value: " ".repeat(5000) + JSON.stringify(resource) }, false],
      [{ type: "text", value: JSON.stringify(resource).replace(/x/g, "\\u0078") }, false],
      [{ type: "json", value: [{ toolCallId: "call", detail: "x".repeat(1000) }] }, false],
    ];
    for (const [output, retained] of cases) {
      const messages: ProviderModelMessage[] = [
        { role: "user", content: "List resources" },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: "list",
            toolName: "integration__list",
            output,
          }],
        },
        { role: "user", content: "Open that resource" },
      ];
      const actual = maskOldToolOutputs(messages)[1];
      if (retained) assertEquals(actual, messages[1]);
      else assertStringIncludes(JSON.stringify(actual), "output omitted");
    }
  });

  it("inspects resource results without invoking getters or proxy reads", () => {
    let getterCalls = 0;
    const valid = { id: "created-resource", description: "x".repeat(1000) };
    Object.defineProperty(valid, "detail", {
      enumerable: true,
      get() {
        getterCalls++;
        throw new Error("getter invoked");
      },
    });
    const accessorId = { description: "x".repeat(1000) };
    Object.defineProperty(accessorId, "id", {
      enumerable: true,
      get() {
        getterCalls++;
        throw new Error("ID getter invoked");
      },
    });
    const proxy = new Proxy({ id: "proxy-resource", description: "x".repeat(1000) }, {
      get(target, key, receiver) {
        if (key === "id") throw new Error("proxy ID read");
        return Reflect.get(target, key, receiver);
      },
    });
    const hiddenId = { description: "x".repeat(1000) };
    Object.defineProperty(hiddenId, "id", { value: "hidden-resource" });
    const unreadable = new Proxy({ id: "unreadable", description: "x".repeat(1000) }, {
      getOwnPropertyDescriptor(target, key) {
        if (key === "id") throw new Error("unreadable descriptor");
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    for (
      const [resource, retained] of [[valid, true], [accessorId, false], [hiddenId, false], [
        proxy,
        true,
      ], [
        unreadable,
        false,
      ]] as const
    ) {
      const messages: ProviderModelMessage[] = [
        { role: "user", content: "Create" },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: "create",
            toolName: "integration__create",
            output: { type: "json", value: resource as Record<string, string> },
          }],
        },
        { role: "user", content: "Continue" },
      ];
      const result = maskOldToolOutputs(messages);
      if (retained) assertEquals(result[1], messages[1]);
      else assertStringIncludes(JSON.stringify(result[1]), "output omitted");
    }
    assertEquals(getterCalls, 0);
  });

  it("compacts correlation-only results instead of treating them as resources", () => {
    for (
      const key of [
        "requestId",
        "request_id",
        "toolCallId",
        "tool_call_id",
        "toolCallID",
        "publicToolCallId",
        "public_tool_call_id",
        "waitingToolCallId",
        "waiting_tool_call_id",
        "providerRequestId",
        "provider_request_id",
        "providerRequestID",
        "messageSpanId",
        "message_span_id",
        "runtimeMessageSpanId",
        "reasoningSpanId",
        "traceId",
        "trace_id",
        "spanId",
        "span_id",
        "parentSpanId",
        "parent_span_id",
        "correlationId",
        "correlation_id",
      ]
    ) {
      const messages: ProviderModelMessage[] = [
        { role: "user", content: "Run an operation" },
        {
          role: "tool",
          content: [{
            type: "tool-result",
            toolCallId: "diagnostic",
            toolName: "integration__status",
            output: { type: "json", value: { [key]: "diagnostic-id", detail: "x".repeat(1000) } },
          }],
        },
        { role: "user", content: "Continue" },
      ];
      assertStringIncludes(JSON.stringify(maskOldToolOutputs(messages)[1]), "output omitted");
    }
  });
});

function toolTurn(
  toolCallId: string,
  toolName: string,
  value: ChatToolResultPart["output"],
  input: Record<string, unknown> = {},
): ProviderModelMessage[] {
  return [
    { role: "user", content: `request ${toolCallId}` },
    { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName, input }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output: value }] },
  ];
}

function skillOutput(marker: string, length = 5_000): ChatToolResultPart["output"] {
  return {
    type: "json",
    value: {
      skillId: "plan",
      instructions: `${marker}:${"x".repeat(length)}`,
      references: [],
      scripts: [],
    },
  };
}

const followUp: ProviderModelMessage = { role: "user", content: "Continue." };

describe("active skill retention", () => {
  for (const toolName of ["load_skill", "veryfront__load_skill"]) {
    it(`keeps only the latest successful ${toolName} activation`, () => {
      const messages: ProviderModelMessage[] = [
        ...toolTurn("old", toolName, skillOutput("OLD_SKILL")),
        ...toolTurn("active", toolName, skillOutput("ACTIVE_SKILL")),
        ...toolTurn("reference", toolName, {
          type: "json",
          value: { skillId: "plan", file: "references/a.md", content: "REFERENCE ".repeat(500) },
        }),
        ...toolTurn("failed", toolName, {
          type: "json",
          value: {
            skillId: "plan",
            instructions: "FAILED ".repeat(800),
            error: "skill unavailable",
          },
        }),
        followUp,
      ];
      const diagnostics: HistoricalToolOutputCompactionDiagnostic[] = [];
      const masked = maskOldToolOutputs(messages, { outputDiagnostics: diagnostics });
      const serialized = JSON.stringify(masked);

      assertEquals(masked[5], messages[5]);
      for (const marker of ["OLD_SKILL", "REFERENCE REFERENCE", "FAILED FAILED"]) {
        assertEquals(serialized.includes(marker), false);
      }
      assertEquals(diagnostics.map((entry) => entry.toolCallId), ["old", "reference", "failed"]);
      for (const entry of diagnostics) {
        assertEquals(entry.source, "provider");
        assertEquals(entry.toolName, toolName);
        assertEquals(entry.reason, "historical_tool_output");
        assert(entry.originalOutputChars > entry.retainedOutputChars);
      }
    });
  }

  it("treats both spellings as one active skill and reads text outputs", () => {
    const messages: ProviderModelMessage[] = [
      ...toolTurn("old", "load_skill", skillOutput("OLD_SKILL")),
      ...toolTurn("active", "veryfront__load_skill", {
        type: "text",
        value: JSON.stringify({ skillId: "plan", instructions: "ACTIVE ".repeat(800) }),
      }),
      followUp,
    ];
    const masked = maskOldToolOutputs(messages);
    assertEquals(JSON.stringify(masked).includes("OLD_SKILL"), false);
    assertEquals(masked[5], messages[5]);
  });

  it("masks a historical skill superseded in the current turn", () => {
    const messages = [
      ...toolTurn("old", "load_skill", skillOutput("OLD_SKILL")),
      ...toolTurn("active", "load_skill", skillOutput("ACTIVE_SKILL")),
    ];
    const serialized = JSON.stringify(maskOldToolOutputs(messages));
    assertEquals(serialized.includes("OLD_SKILL"), false);
    assertStringIncludes(serialized, "ACTIVE_SKILL");
  });

  const repeatedSkillHistories: { name: string; loads: [string, string][] }[] = [
    { name: "the same skill twice", loads: [["plan", "body"], ["plan", "repeat"]] },
    {
      name: "the same skill three times",
      loads: [["plan", "body"], ["plan", "repeat"], ["plan", "repeat"]],
    },
    {
      name: "a skill again after another skill",
      loads: [["plan", "body"], ["review", "body"], ["plan", "repeat"]],
    },
  ];
  // Build the history that the load_skill tool leaves when it answers a repeated load.
  function repeatedSkillHistory(loads: [string, string][], length?: number) {
    return loads.flatMap(([skillId, kind], index) =>
      toolTurn(`load-${index}`, "load_skill", {
        type: "json",
        value: {
          skillId,
          instructions: kind === "repeat"
            ? `Skill "${skillId}" is already loaded in this turn.`
            : `BODY_${skillId}:${"x".repeat(length ?? 5_000)}`,
          references: [],
          scripts: [],
        },
      })
    );
  }

  for (const { name, loads } of repeatedSkillHistories) {
    it(`keeps the full instructions after loading ${name}`, () => {
      const messages = [...repeatedSkillHistory(loads), followUp];
      const masked = maskOldToolOutputs(messages);
      assertEquals(masked[2], messages[2]);
      assertEquals(JSON.stringify(masked).includes("BODY_review"), false);
    });

    it(`compactForStep keeps the full instructions after loading ${name}`, () => {
      const compacted = compactForStep([
        ...repeatedSkillHistory(loads, 9_000),
        { role: "assistant", content: "LONG_ANSWER ".repeat(60_000) },
        followUp,
      ]);
      assertStringIncludes(JSON.stringify(compacted), `BODY_plan:${"x".repeat(9_000)}`);
    });
  }

  it("does not keep an older skill when the latest skill has no full instructions", () => {
    const messages = [
      ...repeatedSkillHistory([["review", "body"], ["plan", "repeat"]]),
      followUp,
    ];
    assertEquals(JSON.stringify(maskOldToolOutputs(messages)).includes("BODY_review"), false);
  });

  it("does not keep an activation-shaped result from another tool", () => {
    const messages = [
      ...toolTurn("other", "load_skill_reference", skillOutput("OTHER_TOOL")),
      followUp,
    ];
    assertEquals(JSON.stringify(maskOldToolOutputs(messages)).includes("OTHER_TOOL"), false);
  });

  it("keeps preserved sources intact beside the active skill", () => {
    const messages = [
      ...toolTurn("preserved", "load_skill", skillOutput("PRESERVED_SKILL")).map((message) =>
        withProviderModelMessageSourceId(message, "trusted")
      ),
      ...toolTurn("active", "load_skill", skillOutput("ACTIVE_SKILL")),
      followUp,
    ];
    const masked = maskOldToolOutputs(messages, { preserveSourceMessageIds: ["trusted"] });
    assertEquals(masked[2], messages[2]);
    assertEquals(masked[5], messages[5]);
  });

  for (const toolName of ["tool_search", "veryfront__tool_search"]) {
    it(`tells the model to search again when it masks ${toolName}`, () => {
      const messages = [
        ...toolTurn("search", toolName, {
          type: "json",
          value: { matches: [{ name: "get_release", description: "SEARCH_BODY ".repeat(90) }] },
        }),
        followUp,
      ];
      const serialized = JSON.stringify(maskOldToolOutputs(messages));
      assertEquals(serialized.includes("SEARCH_BODY"), false);
      assertStringIncludes(serialized, `[${toolName} output omitted (`);
      assertStringIncludes(serialized, "Search again");
    });
  }

  it("compactForStep keeps the active skill when older turns are compressed", () => {
    const compacted = compactForStep([
      ...toolTurn("active", "load_skill", skillOutput("ACTIVE_SKILL", 9_000)),
      { role: "assistant", content: "LONG_ANSWER ".repeat(60_000) },
      followUp,
    ]);
    const serialized = JSON.stringify(compacted);
    assertEquals(serialized.includes("LONG_ANSWER LONG_ANSWER".repeat(20)), false);
    assertStringIncludes(serialized, "ACTIVE_SKILL");
    assertEquals(compacted.at(-1), followUp);
    assert(
      compacted.some((message) =>
        message.role === "assistant" && Array.isArray(message.content) &&
        message.content.some((part) => part.type === "tool-call" && part.toolCallId === "active")
      ),
    );
  });

  it("keeps the skill pair but not large parallel calls beside it", () => {
    const outputDiagnostics: HistoricalToolOutputCompactionDiagnostic[] = [];
    const [request, , result] = toolTurn(
      "active",
      "load_skill",
      skillOutput("ACTIVE_SKILL", 9_000),
    );
    assert(result?.role === "tool");
    const compacted = compactForStep(
      [
        request!,
        {
          role: "assistant",
          content: [
            { type: "text", text: "PARALLEL_TEXT ".repeat(60_000) },
            { type: "tool-call", toolCallId: "other", toolName: "other_tool", input: {} },
            { type: "tool-call", toolCallId: "active", toolName: "load_skill", input: {} },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "other",
              toolName: "other_tool",
              output: { type: "text", value: "done" },
            },
            ...result.content,
          ],
        },
        followUp,
      ],
      0,
      { historicalToolInputRetention: { outputDiagnostics }, requireBudgetFit: true },
    );
    const parts = compacted.flatMap((message) =>
      Array.isArray(message.content) ? message.content.map((part) => ({ ...part })) : []
    );
    assertEquals(
      parts.flatMap((part) => "toolCallId" in part ? [`${part.type}:${part.toolCallId}`] : []),
      ["tool-call:active", "tool-result:active"],
    );
    assertStringIncludes(JSON.stringify(compacted), `ACTIVE_SKILL:${"x".repeat(9_000)}`);
    assertEquals(
      JSON.stringify(compacted).includes("PARALLEL_TEXT PARALLEL_TEXT ".repeat(20)),
      false,
    );
    assertEquals(outputDiagnostics.map((entry) => entry.reason), []);
  });

  it("does not leave a partial replay anchor when it keeps only the skill pair", () => {
    const messages = [
      userReplayMessage("Load the plan.", "user-1"),
      assistantReplayMessage([
        { type: "text", text: "PARALLEL_TEXT ".repeat(60_000) },
        dynamicToolReplayPart("active", "load_skill", { skillId: "plan" }, "output-available", {
          skillId: "plan",
          instructions: `ACTIVE_SKILL:${"x".repeat(9_000)}`,
        }),
      ]),
      userReplayMessage("Continue.", "user-2"),
    ] as unknown as ChatUiMessage[];
    const anchorId = messages[1]!.id;
    const prepared = prepareProviderModelMessagesFromUiMessages(messages, {
      preserveProviderOwnedToolSourceMessageIds: [anchorId],
    });
    assertStringIncludes(JSON.stringify(prepared), "ACTIVE_SKILL");
    assertEquals(
      JSON.stringify(prepared).includes("PARALLEL_TEXT PARALLEL_TEXT ".repeat(20)),
      false,
    );
    assertEquals(
      prepared.some((message) => getProviderModelMessageSourceId(message) === anchorId),
      false,
    );
  });

  it("keeps a real skill whose text equals the repeated-load notice", () => {
    const messages = [
      ...toolTurn("active", "load_skill", {
        type: "json",
        value: {
          skillId: "plan",
          instructions: 'Skill "plan" is already loaded in this turn.',
          references: Array.from({ length: 200 }, (_, index) => `references/guide-${index}.md`),
        },
      }),
      followUp,
    ];
    assertEquals(maskOldToolOutputs(messages)[2], messages[2]);
  });

  it("drops a skill that cannot fit the token budget and reports it", () => {
    const outputDiagnostics: HistoricalToolOutputCompactionDiagnostic[] = [];
    const compacted = compactForStep(
      [...toolTurn("active", "load_skill", skillOutput("ACTIVE_SKILL", 800_000)), followUp],
      0,
      { historicalToolInputRetention: { outputDiagnostics }, requireBudgetFit: true },
    );
    assertEquals(JSON.stringify(compacted).includes("ACTIVE_SKILL"), false);
    assertEquals(outputDiagnostics.map(({ toolCallId, reason }) => ({ toolCallId, reason })), [{
      toolCallId: "active",
      reason: "active_skill_over_token_budget",
    }]);
  });

  it("prepareProviderModelMessagesFromUiMessages keeps the active skill on long histories", () => {
    const messages = [
      userReplayMessage("Load the plan.", "user-1"),
      assistantReplayMessage([
        dynamicToolReplayPart("active", "load_skill", { skillId: "plan" }, "output-available", {
          skillId: "plan",
          instructions: `ACTIVE_SKILL:${"x".repeat(9_000)}`,
        }),
      ]),
      userReplayMessage("LONG_REQUEST ".repeat(60_000), "user-2"),
      userReplayMessage("Continue.", "user-3"),
    ] as unknown as ChatUiMessage[];
    const serialized = JSON.stringify(prepareProviderModelMessagesFromUiMessages(messages));
    assertStringIncludes(serialized, "ACTIVE_SKILL");
    assertEquals(serialized.includes("LONG_REQUEST ".repeat(50)), false);
  });
});
