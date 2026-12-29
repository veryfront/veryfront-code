import type * as React from "react";
import type {
  AttachmentInfo,
  ChatMessage,
  ChatToolPart,
  ConversationSummary,
  ModelOption,
  QuickAction,
  Source,
  UploadedFile,
} from "veryfront/chat";

export const modelOptions: ModelOption[] = [
  {
    value: "anthropic/claude-sonnet-4",
    label: "Claude Sonnet 4",
    provider: "Anthropic",
  },
  { value: "openai/gpt-4.1", label: "GPT-4.1", provider: "OpenAI" },
  {
    value: "google/gemini-2.5-pro",
    label: "Gemini 2.5 Pro",
    provider: "Google",
  },
];

export const quickActions: QuickAction[] = [
  { id: "summarize", label: "Summarize" },
  { id: "compare", label: "Compare" },
  { id: "next-steps", label: "Next steps" },
];

export const sourceList: Source[] = [
  {
    title: "Agent guide",
    url: "/docs/guides/agents",
    score: 0.92,
    // Retrieved passages arrive as the markdown they were stored in.
    snippet:
      "## Agents\nAgents accept **messages**, tools, and context, then emit AG-UI events.",
  },
  {
    title: "Workflow guide",
    url: "/docs/guides/workflows",
    score: 0.76,
    snippet:
      "Workflows model durable multi-step execution with explicit steps and runs.",
  },
  {
    title: "Runs concept",
    url: "/docs/concepts/run",
    score: 0.58,
    snippet: "Runs are durable executions of an agent, workflow, or task.",
  },
];

export const attachments: AttachmentInfo[] = [
  { id: "prd", name: "agent-prd.md", size: 18342, type: "text/markdown" },
  { id: "log", name: "runtime-log.txt", size: 8427, type: "text/plain" },
];

/**
 * Map dropped / picked `File`s to `AttachmentInfo` pills — the shape a real
 * `onAttach`/`onDrop` handler produces once files land in composer state.
 */
export function filesToAttachments(files: FileList): AttachmentInfo[] {
  return Array.from(files).map((file, index) => ({
    id: `${file.name}-${file.size}-${index}`,
    name: file.name,
    size: file.size,
    type: file.type,
  }));
}

export const uploads: UploadedFile[] = [
  { id: "upload-1", name: "run-analysis.csv", size: 24424, type: "text/csv" },
  {
    id: "upload-2",
    name: "prompt-notes.md",
    size: 9812,
    type: "text/markdown",
  },
];

export const completedToolPart: ChatToolPart<"search_docs"> = {
  type: "tool-search_docs",
  toolCallId: "tool-search-docs-1",
  toolName: "search_docs",
  state: "output-available",
  input: { query: "agent run persistence" },
  output: [
    { title: "Runs", confidence: "high" },
    { title: "Agent guide", confidence: "medium" },
  ],
};

export const erroredToolPart: ChatToolPart<"trigger_deploy"> = {
  type: "tool-trigger_deploy",
  toolCallId: "tool-trigger-deploy-1",
  toolName: "trigger_deploy",
  state: "output-error",
  input: { project: "demo" },
  errorText: "Missing deploy token",
};

/** A Salesforce call that stopped because the project hasn't connected Salesforce (the API's answer, 19 Nov 2026). */
export const notConnectedToolPart: ChatToolPart<"salesforce__list_cases"> = {
  type: "tool-salesforce__list_cases",
  toolCallId: "tool-salesforce-list-cases-1",
  toolName: "salesforce__list_cases",
  state: "output-available",
  input: { q: "SELECT Id, CaseNumber FROM Case WHERE IsClosed = false ORDER BY CreatedDate DESC LIMIT 1" },
  output: {
    error: "authentication_required",
    integration: "salesforce",
    connectUrl:
      "https://api.veryfront.com/oauth/connect/salesforce?project_reference=agentic-case-processing&scope=user&redirect=%2F",
    message: "Authentication required for Salesforce.",
  },
};

export const runningToolPart: ChatToolPart<"search_docs"> = {
  type: "tool-search_docs",
  toolCallId: "tool-search-docs-running",
  toolName: "search_docs",
  state: "input-available",
  input: { query: "agent run persistence" },
};

// Skill tool parts render as the compact single-line `ToolCall` variant
// (`<ToolCall variant="compact" />`, auto-default for `load_skill` parts).
export const loadedSkillToolPart: ChatToolPart<"load_skill"> = {
  type: "tool-load_skill",
  toolCallId: "tool-load-skill-1",
  toolName: "load_skill",
  state: "output-available",
  input: { skillId: "support-escalation" },
  output: { loaded: true },
};

export const loadingSkillToolPart: ChatToolPart<"load_skill"> = {
  type: "tool-load_skill",
  toolCallId: "tool-load-skill-loading",
  toolName: "load_skill",
  state: "input-available",
  input: { skillId: "support-escalation" },
};

export const chatMessages: ChatMessage[] = [
  {
    id: "msg-user-1",
    role: "user",
    createdAt: "2026-06-29T09:00:00.000Z",
    parts: [{
      type: "text",
      text: "What should I check before shipping this agent?",
    }],
  },
  {
    id: "msg-assistant-1",
    role: "assistant",
    createdAt: "2026-06-29T09:00:04.000Z",
    parts: [
      {
        type: "reasoning",
        text:
          "The answer should prioritize runtime behavior, run persistence, and tool safety.",
      },
      {
        type: "text",
        text:
          "Check the run lifecycle, streamed AG-UI events, tool input validation, and user-facing error handling before shipping.",
      },
      completedToolPart,
    ],
    metadata: {
      sources: sourceList,
      usage: { inputTokens: 542, outputTokens: 184, reasoningTokens: 36 },
    },
  },
  {
    id: "msg-user-2",
    role: "user",
    createdAt: "2026-06-29T09:01:00.000Z",
    parts: [{ type: "text", text: "Add the deployment risk too." }],
  },
  {
    id: "msg-assistant-2",
    role: "assistant",
    createdAt: "2026-06-29T09:01:03.000Z",
    parts: [
      {
        type: "text",
        text:
          "Deployment risk is mostly about configuration drift. Verify required secrets, runtime environment, and rollback path.",
      },
      erroredToolPart,
    ],
  },
];

const now = Date.now();

export const conversations: ConversationSummary[] = [
  {
    id: "thread-active",
    title: "Release review",
    messageCount: chatMessages.length,
    createdAt: now - 45 * 60 * 1000,
    updatedAt: now - 5 * 60 * 1000,
  },
  {
    id: "thread-yesterday",
    title: "Agent run audit",
    messageCount: 2,
    createdAt: now - 28 * 60 * 60 * 1000,
    updatedAt: now - 26 * 60 * 60 * 1000,
  },
  {
    id: "thread-older",
    title: "Workflow migration notes",
    messageCount: 1,
    createdAt: now - 6 * 24 * 60 * 60 * 1000,
    updatedAt: now - 6 * 24 * 60 * 60 * 1000,
  },
];

export const loadingMessages: ChatMessage[] = [
  chatMessages[0],
  {
    id: "msg-assistant-loading",
    role: "assistant",
    createdAt: "2026-06-29T09:02:00.000Z",
    parts: [{ type: "text", text: "I am checking the latest run state" }],
  },
];

export const markdownExample = [
  "# Shipping an agent",
  "",
  "A full-stack **agent runtime** streams events over AG-UI. This guide is a",
  "quick reference — see the [runs API](https://veryfront.com/docs/runs) for the",
  "complete surface.",
  "",
  "## Release checklist",
  "",
  "Before you promote a run to production, confirm each of the following:",
  "",
  "1. Verify streamed **AG-UI** events arrive in order",
  "2. Confirm run state persists after a reload",
  "3. Check tool inputs *before* execution",
  "",
  "### Nested tasks",
  "",
  "- Runtime",
  "  - Stream watchdog is armed",
  "  - Idle timeout is set to `30s`",
  "- Persistence",
  "  - Run state is written on every step",
  "",
  "> **Note:** a run that stalls without a heartbeat is force-finished by the",
  "> stream watchdog. Keep `heartbeatMs` below the idle timeout.",
  "",
  "---",
  "",
  "## Fetching a run",
  "",
  "Use `veryfront.runs.get(runId)` to read the current status:",
  "",
  "```ts",
  "const run = await veryfront.runs.get(runId);",
  "if (run.status === 'failed') {",
  "  throw new Error(`Run ${run.id} failed: ${run.error}`);",
  "}",
  "console.log(run.status);",
  "```",
  "",
  "Or stream events straight from the CLI:",
  "",
  "```bash",
  "vf runs watch $RUN_ID --json | jq '.status'",
  "```",
  "",
  "## Status reference",
  "",
  "| Status      | Streaming | Terminal |",
  "| ----------- | :-------: | :------: |",
  "| `queued`    | no        | no       |",
  "| `running`   | yes       | no       |",
  "| `completed` | no        | yes      |",
  "| `failed`    | no        | yes      |",
  "",
  "That covers the everyday flow — headings, lists, tables, blockquotes,",
  "inline `code`, links, and fenced code all render inline.",
].join("\n");

export const agentCardMessages = [
  {
    id: "agent-message-1",
    role: "assistant" as const,
    parts: [{ type: "text" as const, text: "I found two release blockers." }],
  },
];

export const agentCardTools = [
  {
    id: "tool-1",
    name: "vf_get_errors",
    args: { project: "demo" },
    status: "completed" as const,
    result: { errors: 0, warnings: 2 },
    executionTime: 824,
  },
  {
    id: "tool-2",
    name: "vf_run_tests",
    args: { filter: "chat" },
    status: "executing" as const,
  },
];

export function createChangeHandler(setInput: (value: string) => void) {
  return (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    setInput(event.currentTarget.value);
  };
}

// A book agent answering from an uploaded PDF (staging run, 9 Dec 2026). Each
// passage the answer quotes is cited once, after its sentences, by passage
// number (`[1]`, `[1, 2]`); the chat shows that marker as the page (`p. 52`).
// The runtime emits one `source-document` part per cited passage: the book's
// title, the page and the passage, trimmed to whole sentences with "…" where
// the book goes on. No knowledge path, upload id or Studio URL reaches the
// reader. Passages are the Project Gutenberg text of those pages.
const BOOK = "Moby-Dick";

export const bookConversation: ChatMessage[] = [
  {
    id: "book-user-1",
    role: "user",
    createdAt: "2026-12-09T10:02:00.000Z",
    parts: [{ type: "text", text: "How does Father Mapple get up into his pulpit?" }],
  },
  {
    id: "book-assistant-1",
    role: "assistant",
    createdAt: "2026-12-09T10:02:06.000Z",
    parts: [
      {
        type: "text",
        text:
          'Father Mapple gets into the pulpit by climbing "a perpendicular side ladder," using "red worsted man-ropes." He climbs it "with a truly sailor-like but still reverential dexterity, hand over hand," as if going up to "the main-top of his vessel." [1, 2]',
      },
      {
        type: "source-document",
        sourceId: "cite-1",
        mediaType: "application/pdf",
        title: BOOK,
        page: 52,
        passage:
          "… Like most old fashioned pulpits, it was a very lofty one, and since a regular stairs to such a height would, by its long angle with the floor, seriously contract the already small area of the chapel, the architect, it seemed, had acted upon the hint of Father Mapple, and finished the pulpit without a stairs, substituting a perpendicular side ladder, like those used in mounting a ship from a boat at sea. The wife of a whaling captain had provided the chapel with a handsome pair of red worsted man-ropes for this ladder, which, being itself nicely headed, and stained with a mahogany colour, the whole contrivance, considering what manner of chapel it was, seemed by no means in bad taste. …",
      },
      {
        type: "source-document",
        sourceId: "cite-2",
        mediaType: "application/pdf",
        title: BOOK,
        page: 52,
        passage:
          "… Halting for an instant at the foot of the ladder, and with both hands grasping the ornamental knobs of the man-ropes, Father Mapple cast a look upwards, and then with a truly sailor-like but still reverential dexterity, hand over hand, mounted the steps as if ascending the main-top of his vessel. …",
      },
    ],
  },
  {
    id: "book-user-2",
    role: "user",
    createdAt: "2026-12-09T10:04:00.000Z",
    parts: [{
      type: "text",
      text:
        "What lay does Bildad first propose for Ishmael, and which lay does Peleg put him down for?",
    }],
  },
  {
    id: "book-assistant-2",
    role: "assistant",
    createdAt: "2026-12-09T10:04:07.000Z",
    parts: [
      {
        type: "text",
        text:
          'Bildad first proposes "the seven hundred and seventy-seventh" lay: "the seven hundred and seventy-seventh wouldn\'t be too much, would it?" [1] Peleg rejects that and says, "I am going to put him down for the three hundredth" — "The three hundredth lay, I say." [2]',
      },
      {
        type: "source-document",
        sourceId: "cite-1",
        mediaType: "application/pdf",
        title: BOOK,
        page: 86,
        passage:
          "… “Well, Captain Bildad,” interrupted Peleg, “what d’ye say, what lay shall we give this young man?” “Thou knowest best,” was the sepulchral reply, “the seven hundred and seventy-seventh wouldn’t be too much, would it?—‘where moth and rust do corrupt, but lay—’” …",
      },
      {
        type: "source-document",
        sourceId: "cite-2",
        mediaType: "application/pdf",
        title: BOOK,
        page: 86,
        passage:
          "… “Seven hundred and seventy-seventh,” again said Bildad, without lifting his eyes; and then went on mumbling—“for where your treasure is, there will your heart be also.” “I am going to put him down for the three hundredth,” said Peleg, “do ye hear that, Bildad! The three hundredth lay, I say.” …",
      },
    ],
  },
];
