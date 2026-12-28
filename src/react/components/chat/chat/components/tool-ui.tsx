/**
 * Tool UI Components
 * @module react/components/chat/components/tool-ui
 */

import * as React from "react";
import { cn } from "../../theme.ts";
import {
  CheckCircleIcon,
  ChevronDownIcon,
  CircleIcon,
  ClockIcon,
  WrenchIcon,
  XCircleIcon,
} from "../../../ui/icons/index.ts";
import { Alert, AlertContent, AlertIcon } from "../../../ui/alert.tsx";
import { Avatar } from "../../../ui/avatar.tsx";
import { Status } from "../../../ui/status.tsx";
import { Button } from "../../../ui/button.tsx";
import { createStrictContext } from "../../../create-strict-context.ts";
import type {
  ChatDynamicToolPart,
  ChatMessage,
  ChatStatus,
  ChatToolPart,
} from "#veryfront/agent/react";
import { type ChatJsonValue, toChatJsonValue } from "#veryfront/chat/json-value.ts";
import { escapeHtml } from "#veryfront/utils/html-escape.ts";
import { getToolApproval } from "../utils/tool-approval.ts";
import { isSkillToolPart } from "../utils/message-parts.ts";
import { CHILD_TOOL_STOPPED_STATE, getSkillToolProps, SkillTool } from "./skill-tool.tsx";
import { ToolStep } from "./tool-step.tsx";
import {
  getToolStepLabel,
  getToolStepPhase,
  type ToolStepPhase,
} from "../utils/tool-step-label.ts";
import { isProduction } from "#veryfront/platform/environment.ts";
import { Reasoning } from "./reasoning.tsx";
import { useMessageContextOptional } from "../contexts/message-context.tsx";
import { readChatContextInBranch, useChatRowContext } from "../contexts/chat-context.tsx";
import {
  getInvokeAgentStreamEvents,
  getInvokeAgentStreamIdentity,
  INVOKE_AGENT_STREAM_EVENT_NAME,
} from "#veryfront/chat/invoke-agent-stream.ts";
import { ChatMarkdown } from "../../chat-markdown.tsx";
import {
  isIntegrationAuthenticationActionResult,
  readToolResultOwnDataProperty,
} from "#veryfront/tool/result.ts";
import {
  IntegrationConnectCard,
  type IntegrationConnectCardProps,
  isConnectableIntegrationId,
} from "./integration-connect-card.tsx";

const TOOL_VALUE_LIMITS = Object.freeze({
  maxContainerEntries: 500,
  maxDepth: 12,
  maxNodes: 2_000,
  maxStringChars: 64 * 1024,
});

/** Tool status configuration mapping state to label and icon */
const TOOL_STATUS_CONFIG: Record<
  string,
  { label: string; icon: React.ReactNode }
> = {
  "input-streaming": {
    label: "Pending",
    icon: <CircleIcon className="size-3.5" />,
  },
  "input-available": {
    label: "Running",
    icon: <ClockIcon className="size-3.5 animate-pulse" />,
  },
  "approval-requested": {
    label: "Awaiting Approval",
    icon: <ClockIcon className="size-3.5 text-yellow-600" />,
  },
  "approval-responded": {
    label: "Responded",
    icon: <CheckCircleIcon className="size-3.5 text-blue-600" />,
  },
  "output-available": {
    label: "Completed",
    icon: <CheckCircleIcon className="size-3.5" />,
  },
  "output-error": {
    label: "Error",
    icon: <XCircleIcon className="size-3.5" />,
  },
  "output-denied": {
    label: "Denied",
    icon: <XCircleIcon className="size-3.5" />,
  },
  // Synthetic: a still-running child tool frozen once the turn was stopped.
  [CHILD_TOOL_STOPPED_STATE]: {
    label: "Stopped",
    icon: <CircleIcon className="size-3.5 text-[var(--faint)]" />,
  },
  // Legacy states
  call: {
    label: "Running",
    icon: <ClockIcon className="size-3.5 animate-pulse" />,
  },
  "partial-call": {
    label: "Running",
    icon: <ClockIcon className="size-3.5 animate-pulse" />,
  },
  result: {
    label: "Completed",
    icon: <CheckCircleIcon className="size-3.5" />,
  },
  error: {
    label: "Error",
    icon: <XCircleIcon className="size-3.5" />,
  },
};

/** Render tool status badge. */
export function ToolStatusBadge(
  { state, className }: { state: string; className?: string },
): React.JSX.Element {
  const config = TOOL_STATUS_CONFIG[state];

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border border-[var(--outline-border)] px-2 py-0.5 text-[11px] font-medium leading-none text-[var(--foreground)]",
        className,
      )}
    >
      {config?.icon ?? <CircleIcon className="size-3.5" />}
      {config?.label ?? state}
    </span>
  );
}

/**
 * Format JSON with syntax highlighting
 * Note: Escapes HTML first to prevent XSS, then applies safe highlighting
 */
function formatJsonSnapshotWithHighlight(
  snapshot: ChatJsonValue,
): React.ReactNode {
  const jsonStr = typeof snapshot === "string" ? snapshot : JSON.stringify(snapshot, null, 2);

  // SECURITY: Escape HTML first to prevent XSS attacks
  const escaped = escapeHtml(jsonStr);

  // After escapeHtml, `"` → `&quot;`, `&` → `&amp;`, `<` → `&lt;`, `>` → `&gt;`.
  // The inner character class allows any escaped entity except `&quot;` itself
  // (which signals the string boundary), so keys/values containing `&`, `<`, `>`
  // are matched correctly. Without this, `[^&]*` would stop at the first `&amp;`
  // inside a key or value and the span would be omitted.
  const ESCAPED_STRING_INNER = "(?:[^&]|&(?:amp|lt|gt|apos|#\\d+);)*";
  const highlighted = escaped
    .replace(
      new RegExp(`&quot;(${ESCAPED_STRING_INNER})&quot;:`, "g"),
      '<span class="text-green-600">&quot;$1&quot;</span>:',
    )
    .replace(
      new RegExp(`: &quot;(${ESCAPED_STRING_INNER})&quot;`, "g"),
      ': <span class="text-amber-600">&quot;$1&quot;</span>',
    )
    // Match integers, floats, and scientific notation; also values inside arrays.
    .replace(/: (-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g, ': <span class="text-blue-600">$1</span>')
    .replace(/: (true|false)\b/g, ': <span class="text-purple-600">$1</span>');

  return (
    <pre
      className="whitespace-pre-wrap font-mono text-sm"
      dangerouslySetInnerHTML={{ __html: highlighted }}
    />
  );
}

function formatJsonWithHighlight(obj: unknown): React.ReactNode {
  if (obj == null) return null;
  return formatJsonSnapshotWithHighlight(
    toChatJsonValue(obj, TOOL_VALUE_LIMITS),
  );
}

function renderOutputAsTable(output: ChatJsonValue): React.ReactNode | null {
  if (!Array.isArray(output) || output.length === 0) return null;

  const firstItem = output[0];
  if (typeof firstItem !== "object" || firstItem == null) return null;

  const keys = Object.keys(firstItem);
  if (keys.length === 0) return null;

  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm">
        <thead>
          <tr className="border-b border-[var(--edge)]">
            {keys.map((key) => (
              <th
                key={key}
                className="px-4 py-2 text-left font-medium text-[var(--foreground)]"
              >
                {key.replace(/_/g, " ").replace(
                  /\b\w/g,
                  (c) => c.toUpperCase(),
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {output.map((row, i) => {
            const record = row as Record<string, unknown> | null;

            return (
              <tr key={i} className="border-b border-[var(--edge)]">
                {keys.map((key) => (
                  <td
                    key={key}
                    className="px-4 py-2 text-[var(--foreground)]"
                  >
                    {String(record?.[key] ?? "")}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function hasVisibleToolOutput(output: unknown): boolean {
  return output !== undefined && output !== null;
}

/**
 * Tool call card component - renders tool invocations with parameters and results
 * Styled to match AI Elements (https://ai-sdk.dev/elements)
 *
 * Skill tools (`load_skill`, `load_skill_reference`, `execute_skill_script`)
 * are a compact single-line variant of a tool call, so they render as the
 * `SkillTool` row rather than the full params/result card. This keeps skills
 * and tools under one component — callers render `<ToolCall tool={part} />` for
 * either.
 */
// ---------------------------------------------------------------------------
// ToolCall — compound, render-or-compose (mirrors `Message`).
//
// `<ToolCall tool={part} />` renders one plain line by default (in development
// it opens to the params / result / error); `variant="card"` renders the full
// card (trigger + collapsible body). Pass children to recompose from `ToolCall.Trigger`,
// `ToolCall.Body`, `ToolCall.Input`, `ToolCall.Output`, `ToolCall.Error` — each
// reads `useToolCall()`. `Input`/`Output` take children to swap the rendered
// value; every part takes `className`. Skill tools (or `variant="compact"`)
// render the single-line row by default and accept children to replace it.
// ---------------------------------------------------------------------------

/** Per-tool state shared with `ToolCall.*` sub-parts. */
export interface ToolCallContextValue {
  /** The tool part being rendered (its name, state, input, output, error). */
  tool: ChatToolPart | ChatDynamicToolPart;
  /** Whether the collapsible body is currently open. */
  isExpanded: boolean;
  /** Toggle the expanded state; fires the `onToggle` prop with the next state. */
  toggle: (e: React.MouseEvent<HTMLButtonElement>) => void;
  /** Whether the tool produced a non-nullish `output`. */
  hasOutput: boolean;
  /** Whether the tool carries `errorText`. */
  hasError: boolean;
}

const [ToolCallContext, useToolCallContext] = createStrictContext<ToolCallContextValue>(
  "useToolCall",
  "a ToolCall",
);

/**
 * Read the current `ToolCall`'s state from a `ToolCall.*` sub-part.
 * Throws when called outside a `ToolCall` / `ToolCall.Root`.
 *
 * @example
 * ```tsx
 * function ExpandLabel() {
 *   const { isExpanded, toggle } = useToolCall();
 *   return <button onClick={toggle}>{isExpanded ? "Hide" : "Show"}</button>;
 * }
 * // <ToolCall.Root tool={part}><ExpandLabel /></ToolCall.Root>
 * ```
 */
export const useToolCall = useToolCallContext;

type JsonRecord = Record<string, ChatJsonValue>;

function jsonRecord(value: unknown): JsonRecord | undefined {
  const json = toChatJsonValue(value, TOOL_VALUE_LIMITS);
  return typeof json === "object" && json !== null && !Array.isArray(json)
    ? json as JsonRecord
    : undefined;
}

function stringValue(record: JsonRecord | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Whether a tool call can fold into a combined row with its neighbours: an
 * ordinary call, not a child-agent card or an app's Connect card, which carry
 * their own UI.
 */
export function isCombinableToolCall(tool: ChatToolPart | ChatDynamicToolPart): boolean {
  return !getToolApproval(tool) && !isInvokeAgentTool(tool) &&
    !readIntegrationConnectAction(tool.output);
}

function isInvokeAgentTool(tool: ChatToolPart | ChatDynamicToolPart): boolean {
  return tool.toolName === "invoke_agent" || tool.toolName === "veryfront__invoke_agent";
}

function isToolRunning(tool: ChatToolPart | ChatDynamicToolPart): boolean {
  return tool.state === "input-streaming" || tool.state === "input-available" ||
    tool.state === "output-streaming";
}

type InvokeAgentChildTool = ChatDynamicToolPart & { inputText?: string };

interface InvokeAgentStreamView {
  reasoning: string;
  reasoningActive: boolean;
  /** Child agent display name streamed from the runtime (falls back to the id). */
  agentName?: string;
  /** Child agent avatar URL streamed from the runtime. */
  avatarUrl?: string;
  items: Array<
    | { type: "text"; text: string }
    | { type: "tool"; toolCallId: string }
  >;
  tools: Map<string, InvokeAgentChildTool>;
}

function childEventString(event: Record<string, unknown>, key: string): string {
  const value = event[key];
  return typeof value === "string" ? value : "";
}

/**
 * Tool states that mean "waiting on a person", not "running". A turn that ends
 * while one of these is pending is paused, never stopped.
 */
const AWAITING_HUMAN_STATES: ReadonlySet<string> = new Set([
  "approval-requested",
  "approval-responded",
]);

/**
 * How an unfinished `invoke_agent` card reads once its turn stops streaming.
 *
 * The client gets no explicit "this child was cancelled" event, so the state is
 * inferred. Infer it only where the inference holds:
 * - outside a live transcript (a standalone card) infer nothing;
 * - while the chat is still `submitted`/`streaming` the turn has only moved on
 *   to another message, so the child is still running;
 * - a turn that ended in `error` killed the child, so the card reports the
 *   failure rather than claiming the user stopped it;
 * - an approval-gated tool is paused on the user, so it keeps its own state.
 *
 * A provider that omits `status` (a hand-built `ChatContext`) falls back to the
 * message's own streaming flag.
 */
function resolveInterruption(input: {
  toolState: string;
  isInTranscript: boolean;
  isMessageStreaming: boolean;
  chatStatus: ChatStatus | undefined;
}): "none" | "stopped" | "failed" {
  const { toolState, isInTranscript, isMessageStreaming, chatStatus } = input;
  if (!isInTranscript || isMessageStreaming) return "none";
  if (AWAITING_HUMAN_STATES.has(toolState)) return "none";
  if (chatStatus === "error") return "failed";
  if (chatStatus === "submitted" || chatStatus === "streaming") return "none";
  return "stopped";
}

/**
 * Best-effort parse of a streamed `inputText` JSON string into an object, so a
 * child tool's `Parameters` block highlights the same way the top-level tool
 * card does even when the runtime only streamed the raw input text.
 */
function parseChildInputText(inputText: string | undefined): unknown {
  if (!inputText || !inputText.trim()) return undefined;
  try {
    return JSON.parse(inputText);
  } catch {
    return undefined;
  }
}

function reduceInvokeAgentStream(
  events: Array<Record<string, unknown> & { type: string }>,
): InvokeAgentStreamView {
  const view: InvokeAgentStreamView = {
    reasoning: "",
    reasoningActive: false,
    items: [],
    tools: new Map(),
  };

  function appendText(text: string): void {
    if (!text) return;
    const lastItem = view.items.at(-1);
    if (lastItem?.type === "text") {
      lastItem.text += text;
      return;
    }
    view.items.push({ type: "text", text });
  }

  function addTool(toolCallId: string): void {
    if (!view.items.some((item) => item.type === "tool" && item.toolCallId === toolCallId)) {
      view.items.push({ type: "tool", toolCallId });
    }
  }

  for (const event of events) {
    if (event.type === "reasoning-start") {
      view.reasoningActive = true;
      continue;
    }
    if (event.type === "reasoning-delta") {
      view.reasoningActive = true;
      view.reasoning += childEventString(event, "delta");
      continue;
    }
    if (event.type === "reasoning-end") {
      view.reasoningActive = false;
      continue;
    }
    if (event.type === "text-delta") {
      appendText(childEventString(event, "delta"));
      continue;
    }

    const toolCallId = childEventString(event, "toolCallId");
    if (!toolCallId) continue;
    const existing = view.tools.get(toolCallId);
    if (event.type === "tool-input-start") {
      addTool(toolCallId);
      view.tools.set(toolCallId, {
        type: "dynamic-tool",
        toolCallId,
        toolName: childEventString(event, "toolName") || "tool",
        state: "input-streaming",
        input: {},
        inputText: "",
      });
      continue;
    }
    if (event.type === "tool-input-delta" && existing) {
      existing.inputText = `${existing.inputText ?? ""}${
        childEventString(event, "inputTextDelta")
      }`;
      continue;
    }
    if (event.type === "tool-input-available") {
      addTool(toolCallId);
      view.tools.set(toolCallId, {
        type: "dynamic-tool",
        toolCallId,
        toolName: childEventString(event, "toolName") || existing?.toolName || "tool",
        state: "input-available",
        input: Object.hasOwn(event, "input")
          ? event.input
          : parseChildInputText(existing?.inputText) ?? existing?.input ?? {},
      });
      continue;
    }
    if (event.type === "tool-output-available") {
      addTool(toolCallId);
      view.tools.set(toolCallId, {
        type: "dynamic-tool",
        toolCallId,
        toolName: existing?.toolName ?? "tool",
        state: "output-available",
        // Prefer parsed streamed input over the `{}` placeholder set by
        // `tool-input-start` when no `tool-input-available` event arrived.
        input: parseChildInputText(existing?.inputText) ?? existing?.input ?? {},
        output: Object.hasOwn(event, "output") ? event.output : null,
      });
      continue;
    }
    if (event.type === "tool-output-error" || event.type === "tool-input-error") {
      addTool(toolCallId);
      view.tools.set(toolCallId, {
        type: "dynamic-tool",
        toolCallId,
        toolName: existing?.toolName ?? "tool",
        state: "output-error",
        input: existing?.input ?? {},
        errorText: childEventString(event, "errorText") || childEventString(event, "error") ||
          "Tool execution failed",
      });
    }
  }

  return view;
}

function useInvokeAgentStreamView(toolCallId: string): InvokeAgentStreamView {
  const message = useMessageContextOptional()?.message;
  return React.useMemo(() => {
    let agentName: string | undefined;
    let avatarUrl: string | undefined;
    const events = (message?.parts ?? []).flatMap((part) => {
      if (part.type !== `data-${INVOKE_AGENT_STREAM_EVENT_NAME}`) return [];
      if (!part.data || typeof part.data !== "object") return [];
      if ((part.data as Record<string, unknown>).toolCallId !== toolCallId) return [];
      const identity = getInvokeAgentStreamIdentity(part.data);
      agentName = identity.agentName ?? agentName;
      avatarUrl = identity.avatarUrl ?? avatarUrl;
      return getInvokeAgentStreamEvents(part.data);
    });
    const view = reduceInvokeAgentStream(events);
    view.agentName = agentName;
    view.avatarUrl = avatarUrl;
    return view;
  }, [message?.parts, toolCallId]);
}

/** Studio-style child-agent card used by the automatic `invoke_agent` renderer. */
function InvokeAgentToolCall(
  { className, icon, ref }: Pick<ToolCallProps, "className" | "icon" | "ref">,
): React.ReactElement {
  const { tool, isExpanded, toggle } = useToolCall();
  const messageContext = useMessageContextOptional();
  const chat = useChatRowContext();
  const childStream = useInvokeAgentStreamView(tool.toolCallId);
  const input = jsonRecord(tool.input);
  const rawOutput = jsonRecord(tool.output);
  const output = jsonRecord(rawOutput?.structuredContent) ?? rawOutput;
  const status = stringValue(output, "status")?.toLowerCase();
  const explicitStopped = status === "cancelled" || status === "canceled" ||
    status === "stopped" || tool.errorText === "Stopped by user";
  const failed = !explicitStopped &&
    (tool.state === "output-error" || status === "failed" || status === "error" ||
      output?.ok === false);
  const completed = tool.state === "output-available" || status === "completed" ||
    output?.ok === true;
  // The turn ended before this child produced a terminal result. Freeze the
  // card (and its live child rows) instead of leaving a forever-"Running" card.
  const interruption = completed || failed || explicitStopped ? "none" : resolveInterruption({
    toolState: tool.state,
    isInTranscript: messageContext != null,
    isMessageStreaming: messageContext?.isStreaming ?? false,
    chatStatus: chat?.status,
  });
  const stopped = explicitStopped || interruption === "stopped";
  const statusProps = failed || interruption === "failed"
    ? { label: "Failed", color: "red" as const }
    : stopped
    ? { label: "Stopped", color: "gray" as const }
    : completed
    ? { label: "Completed", color: "green" as const }
    : { label: "Running", color: "blue" as const, pulse: true };
  const agentId = stringValue(input, "agent_id") ?? stringValue(output, "agentId");
  const humanizedId = agentId
    ? agentId.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase())
    : "Child agent";
  // Prefer the runtime-streamed display name; fall back to a humanized id.
  const title = childStream.agentName ?? humanizedId;
  const avatarUrl = childStream.avatarUrl ?? stringValue(output, "avatarUrl");
  const summary = jsonRecord(output?.summary);
  const result = tool.errorText ?? stringValue(output, "text") ?? stringValue(output, "error") ??
    stringValue(output, "terminalErrorMessage") ?? stringValue(summary, "text");
  const reportsFailure = failed || interruption === "failed";
  const fallbackResponse = reportsFailure
    ? (result ?? "The child agent run failed before returning a usable result.")
    : result;
  const instructions = stringValue(input, "prompt") ?? stringValue(input, "description");
  const hasStreamedText = childStream.items.some((item) => item.type === "text");
  const response = hasStreamedText && !reportsFailure ? undefined : fallbackResponse;
  const phase = completed || reportsFailure || stopped
    ? "result"
    : childStream.items.length > 0
    ? "working"
    : childStream.reasoning
    ? "reasoning"
    : "instructions";
  const [instructionsOpen, setInstructionsOpen] = React.useState(phase === "instructions");
  const previousPhaseRef = React.useRef(phase);
  if (previousPhaseRef.current !== phase) {
    previousPhaseRef.current = phase;
    setInstructionsOpen(phase === "instructions");
  }
  const showBody = isExpanded && Boolean(
    instructions || childStream.reasoning || response || childStream.items.length,
  );

  return (
    <div
      ref={ref}
      className={cn(
        "not-prose w-full rounded-[var(--radius-md)] border border-[var(--outline-border)] bg-transparent p-4",
        className,
      )}
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={isExpanded}
        className="flex w-full items-center justify-between gap-3 text-left"
      >
        <span className="flex min-w-0 items-center gap-2">
          {icon
            ? (
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-sm font-medium text-[var(--foreground)]">
                {icon}
              </span>
            )
            : <Avatar name={title} avatarSrc={avatarUrl} tone="muted" className="size-8" />}
          <span className="min-w-0 truncate text-sm font-medium text-[var(--foreground)]">
            {title}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <Status {...statusProps} />
          <ChevronDownIcon
            className={cn(
              "size-3.5 text-[var(--faint)] transition-transform",
              isExpanded ? "rotate-180" : "-rotate-90",
            )}
          />
        </span>
      </button>
      {showBody && (
        <div className="mt-3 space-y-3 border-t border-[var(--edge)] pt-3">
          {instructions && (
            // Reuse the main chat's reasoning disclosure so the child card's
            // "Instructions" reads identically to a "Thought for …" toggle.
            <Reasoning.Root
              text={instructions}
              open={instructionsOpen}
              onOpenChange={setInstructionsOpen}
            >
              <Reasoning.Trigger labels={{ thinking: "Instructions", thought: "Instructions" }} />
              <Reasoning.Content className="whitespace-pre-wrap">
                {instructions}
              </Reasoning.Content>
            </Reasoning.Root>
          )}
          {childStream.reasoning && (
            <Reasoning
              text={childStream.reasoning}
              isStreaming={childStream.reasoningActive}
            />
          )}
          {childStream.items.map((item, index) => {
            if (item.type === "text") {
              return (
                <ChatMarkdown
                  key={`text-${index}`}
                  className="text-sm leading-6 text-[var(--foreground)]"
                >
                  {item.text}
                </ChatMarkdown>
              );
            }
            const childTool = childStream.tools.get(item.toolCallId);
            if (!childTool) return null;
            // Freeze a child tool that was still running when the turn ended,
            // so its row (or skill shimmer) doesn't claim to be running forever.
            const frozen = (stopped || reportsFailure) && isToolRunning(childTool)
              ? { ...childTool, state: CHILD_TOOL_STOPPED_STATE as ChatDynamicToolPart["state"] }
              : childTool;
            return <ToolCallRoot key={childTool.toolCallId} tool={frozen} />;
          })}
          {response && (
            <ChatMarkdown className="text-sm leading-6 text-[var(--foreground)]">
              {response}
            </ChatMarkdown>
          )}
        </div>
      )}
    </div>
  );
}

interface IntegrationConnectAction {
  integration: string;
  message?: string;
  projectReference?: string;
  scope?: "project";
  reconnect: boolean;
}

/** A trimmed, non-blank own data string from a tool result, without invoking an accessor. */
function ownStringValue(output: unknown, key: string): string | undefined {
  const value = readToolResultOwnDataProperty(output, key);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** A tool result that stopped because its app isn't connected, as the Connect card reads it. */
function readIntegrationConnectAction(output: unknown): IntegrationConnectAction | undefined {
  if (!isIntegrationAuthenticationActionResult(output)) return undefined;
  const integration = ownStringValue(output, "integration");
  const connectUrl = ownStringValue(output, "connectUrl");
  if (!integration || !connectUrl) return undefined;
  let projectReference: string | undefined;
  let scope: string | undefined;
  try {
    // A fixed base reads a relative connect URL (`/oauth/connect/linear?projectId=…`) too;
    // only the query is used, never the origin.
    const params = new URL(connectUrl, "https://connect-url.invalid").searchParams;
    projectReference = params.get("project_reference") ?? params.get("projectId") ?? undefined;
    scope = params.get("scope") ?? undefined;
  } catch {
    projectReference = undefined;
  }
  return {
    integration,
    message: ownStringValue(output, "message"),
    // A tool-supplied value only reaches a shell command when it is a plain id.
    projectReference: projectReference && /^[A-Za-z0-9_-]{1,128}$/.test(projectReference)
      ? projectReference
      : undefined,
    // A shared connection needs `--scope project`; the CLI otherwise connects the user.
    scope: scope === "project" ? "project" : undefined,
    reconnect: ownStringValue(output, "error") === "reconnect_required",
  };
}

/** Whether a part of `message` names this tool call, directly or as a sub-agent stream event. */
function messageHasToolCall(message: ChatMessage, toolCallId: string): boolean {
  return message.parts.some((part) => {
    const record = part as { toolCallId?: unknown; data?: unknown };
    if (record.toolCallId === toolCallId) return true;
    const event = (record.data as { event?: { toolCallId?: unknown } } | undefined)?.event;
    return event?.toolCallId === toolCallId;
  });
}

/**
 * Reloading resends the last user message, so Try again only belongs to the latest
 * turn. A tool in an older message, or one the chat's messages don't contain, offers
 * none. Without a message list there is nothing to compare, so the caller decides.
 */
function isInLatestMessage(
  messages: readonly ChatMessage[] | undefined,
  toolCallId: string,
): boolean {
  const latest = messages?.at(-1);
  if (!latest) return true;
  return messageHasToolCall(latest, toolCallId);
}

/** Mounted only for the current idle turn. Leaving it cancels any pending resume. */
function LocalConnectCard({ onRetry, ...props }: IntegrationConnectCardProps): React.ReactElement {
  const [state, setState] = React.useState<"command" | "ready" | "pending" | "failed">("command");
  const pending = React.useRef<AbortController | null>(null);
  const latestRetry = React.useRef(onRetry);
  React.useLayoutEffect(() => {
    latestRetry.current = onRetry;
  });
  React.useLayoutEffect(() => {
    if (
      !isReaderView() && ["localhost", "127.0.0.1", "[::1]"].includes(document.location.hostname)
    ) {
      setState("ready");
    }
    return () => pending.current?.abort();
  }, []);

  async function connect() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setState("pending");
    // Only the dev host can confirm a new connection. Never navigate to tool output.
    let response: Response | undefined;
    try {
      response = await fetch("/_veryfront/integration-connect", {
        method: "POST",
        headers: {
          "X-Veryfront-Integration": props.integration,
          "X-Veryfront-Scope": props.scope ?? "user",
        },
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      // The local host may not support interactive connections.
    }
    if (controller.signal.aborted) return;
    pending.current = null;
    if (response?.status !== 204) {
      setState("failed");
      return;
    }
    setState("ready");
    latestRetry.current?.();
  }

  return (
    <>
      <IntegrationConnectCard
        {...props}
        onConnect={state === "ready" || state === "pending" ? () => void connect() : undefined}
        onRetry={state === "pending" ? undefined : onRetry}
      />
      {state === "pending" && <p role="status">Waiting for approval in your browser…</p>}
      {state === "failed" && (
        <p role="status">Connection not confirmed. Use the command above to connect.</p>
      )}
    </>
  );
}

/** Props accepted by `ToolCall` / `ToolCall.Root`. */
export interface ToolCallProps {
  /** The tool part to render (invocation name, state, input, output, error). */
  tool: ChatToolPart | ChatDynamicToolPart;
  className?: string;
  /** Override the leading tool icon (card variant). */
  icon?: React.ReactNode;
  /**
   * `card` (full params/result) or `compact` (single-line row). Skill tools
   * default to `compact`; any other tool defaults to one plain line, which in
   * development opens to the params and result. This is a presentation axis —
   * NOT a severity/type.
   */
  variant?: "card" | "compact";
  /** Initial expanded state of the card (default: auto from tool state). */
  defaultExpanded?: boolean;
  /** Called when the card is toggled; receives the next state + event. */
  onToggle?: (next: boolean, e: React.MouseEvent<HTMLButtonElement>) => void;
  /** Compose your own card or replace the compact row. */
  children?: React.ReactNode;
  /** React 19: ref is a regular prop. */
  ref?: React.Ref<HTMLDivElement>;
}

interface VeryfrontChatRuntimeGlobal {
  __RSC_DEV__?: boolean;
  __VERYFRONT_DEV__?: boolean;
  __VERYFRONT_SSR__?: boolean;
}

/**
 * Whether this chat is in front of the people an app is for, not its builder.
 * Every tool call is one plain line; in development it opens to the parameters
 * and result, in production it doesn't. The server reads
 * the environment; the browser reads the dev flag the page handler writes.
 */
function isReaderView(): boolean {
  const runtime = globalThis as VeryfrontChatRuntimeGlobal;
  const isServer = runtime.__VERYFRONT_SSR__ === true || typeof window === "undefined";
  if (isServer) return isProduction();
  return runtime.__VERYFRONT_DEV__ !== true && runtime.__RSC_DEV__ !== true;
}

/** The plain line a reader sees for a tool call on a deployed page. */
function getToolStepProps(
  tool: ChatToolPart | ChatDynamicToolPart,
): { label: string; phase: ToolStepPhase } {
  const phase = getToolStepPhase(tool);
  return { label: getToolStepLabel(tool.toolName, phase, tool.display), phase };
}

/**
 * `ToolCall.Root` — context provider + the card wrapper. No children renders
 * the default anatomy (`Trigger` + `Body`); pass children to recompose. Skill /
 * compact tools render a single-line row by default and accept replacement children.
 */
function ToolCallRoot(
  { tool, className, icon, variant, defaultExpanded, onToggle, children, ref }: ToolCallProps,
): React.ReactElement {
  // Try again reruns the turn the way the message's Regenerate action does.
  const chat = useChatRowContext();
  const messageContext = useMessageContextOptional();
  // In a message, the row context knows the latest id, so the row doesn't
  // re-render per token. A standalone ToolCall has to look in the messages.
  const inLatestMessage = messageContext
    ? chat?.latestMessageId === undefined || chat.latestMessageId === messageContext.message.id
    : isInLatestMessage(readChatContextInBranch()?.messages, tool.toolCallId);
  const retry = inLatestMessage ? messageContext?.onRegenerate ?? chat?.onReload : undefined;
  const hasOutput = hasVisibleToolOutput(tool.output);
  const hasError = Boolean(tool.errorText);
  const usesDefaultInvokeRenderer = variant === undefined && children === undefined &&
    isInvokeAgentTool(tool);
  // Collapse tool cards by default. Fast server-side tools (e.g.
  // `search_knowledge`) resolve near-instantly and otherwise stack up
  // expanded, burying the assistant's actual reply. The trigger row still
  // shows the tool name + status badge, and the chevron expands on demand.
  // Errors stay open so failures aren't hidden behind a click.
  const shouldExpandByDefault = hasError || (usesDefaultInvokeRenderer && isToolRunning(tool));
  const [isExpanded, setIsExpanded] = React.useState(
    defaultExpanded ?? shouldExpandByDefault,
  );
  const detailsId = React.useId();
  const previousAutoExpandRef = React.useRef(shouldExpandByDefault);
  if (
    defaultExpanded === undefined &&
    previousAutoExpandRef.current !== shouldExpandByDefault
  ) {
    previousAutoExpandRef.current = shouldExpandByDefault;
    setIsExpanded(shouldExpandByDefault);
  }

  const toggle = (e: React.MouseEvent<HTMLButtonElement>) => {
    const next = !isExpanded;
    setIsExpanded(next);
    onToggle?.(next, e);
  };

  const context: ToolCallContextValue = {
    tool,
    isExpanded,
    toggle,
    hasOutput,
    hasError,
  };

  const connectAction = variant === undefined && children === undefined
    ? readIntegrationConnectAction(tool.output)
    : undefined;
  if (connectAction && isConnectableIntegrationId(connectAction.integration)) {
    const Card = retry && !chat?.isLoading ? LocalConnectCard : IntegrationConnectCard;
    return (
      <ToolCallContext.Provider value={context}>
        <Card
          key={JSON.stringify([
            messageContext?.message.id ?? chat?.latestMessageId,
            tool.toolCallId,
            connectAction.integration,
            connectAction.scope,
          ])}
          ref={ref}
          className={className}
          integration={connectAction.integration}
          message={connectAction.message}
          projectReference={connectAction.projectReference}
          scope={connectAction.scope}
          reconnect={connectAction.reconnect}
          onRetry={retry}
        />
      </ToolCallContext.Provider>
    );
  }

  const approval = getToolApproval(tool, messageContext?.message.parts);
  if (approval && children === undefined) {
    const label = approval.status === "open"
      ? "Waiting for approval"
      : approval.status === "cancelled"
      ? "Cancelled"
      : approval.status === "expired"
      ? "Expired"
      : approval.decision === "approved"
      ? "Approved"
      : approval.decision === "denied"
      ? "Denied"
      : "Responded";
    return (
      <ToolCallContext.Provider value={context}>
        <section
          ref={ref}
          className={cn(
            "not-prose min-w-0 rounded-[var(--radius-md)] border border-[var(--outline-border)] p-4",
            className,
          )}
          aria-label="Tool approval"
        >
          <p className="text-sm font-medium" role="status">{label}</p>
          <p className="text-sm">{approval.title}</p>
          {approval.expiresAt && (
            <p className="text-xs">
              Expires: <time dateTime={approval.expiresAt}>{approval.expiresAt}</time>
            </p>
          )}
          {approval.devDecisionUrl && (
            // One set of buttons per approval: a later approval for the same call starts fresh.
            <DevApprovalButtons key={approval.devDecisionUrl} url={approval.devDecisionUrl} />
          )}
          {
            /* The arguments say what is being approved, so a reader sees them
              even on a deployed page. The result and error stay behind the
              reader-view guard the default line already applies: deciding the
              call never turns a tool's internals into transcript. */
          }
          <ToolCallInput />
          {!isReaderView() && (
            <>
              <ToolCallOutput />
              <ToolCallError />
            </>
          )}
        </section>
      </ToolCallContext.Provider>
    );
  }

  if (usesDefaultInvokeRenderer) {
    return (
      <ToolCallContext.Provider value={context}>
        <InvokeAgentToolCall className={className} icon={icon} ref={ref} />
      </ToolCallContext.Provider>
    );
  }

  // Compact row for skill tools (or when forced), a presentation variant.
  const isSkill = isSkillToolPart(tool);
  const isCompact = variant === "compact" || (variant !== "card" && isSkill);
  if (isCompact) {
    return (
      <ToolCallContext.Provider value={context}>
        {children ??
          (isSkill
            ? <SkillTool {...getSkillToolProps(tool)} />
            : <ToolStep {...getToolStepProps(tool)} />)}
      </ToolCallContext.Provider>
    );
  }

  // The default: one plain line, everywhere. In development the line opens to
  // the parameters, result and error; on a deployed page it doesn't, so the
  // people an app is for never see tool internals.
  if (variant !== "card" && children === undefined) {
    if (isReaderView()) {
      return (
        <ToolCallContext.Provider value={context}>
          <div ref={ref} className={cn("not-prose min-w-0", className)}>
            <ToolStep {...getToolStepProps(tool)} />
          </div>
        </ToolCallContext.Provider>
      );
    }
    return (
      <ToolCallContext.Provider value={context}>
        <div ref={ref} className={cn("not-prose flex min-w-0 flex-col gap-2", className)}>
          <button
            type="button"
            aria-expanded={isExpanded}
            aria-controls={isExpanded ? detailsId : undefined}
            onClick={toggle}
            className="group flex min-w-0 items-center gap-1.5 text-left"
          >
            <ToolStep as="span" {...getToolStepProps(tool)} />
            <ChevronDownIcon
              className={cn(
                "size-3.5 shrink-0 text-[var(--faint)] transition-transform",
                isExpanded && "rotate-180",
              )}
            />
          </button>
          {isExpanded && (
            <div id={detailsId} className="ml-5.5 min-w-0">
              <ToolCallInput />
              <ToolCallOutput />
              <ToolCallError />
            </div>
          )}
        </div>
      </ToolCallContext.Provider>
    );
  }

  return (
    <ToolCallContext.Provider value={context}>
      <div
        ref={ref}
        className={cn(
          "not-prose w-full overflow-hidden rounded-[var(--radius-md)] border border-[var(--outline-border)] bg-transparent px-4 py-2.5",
          className,
        )}
      >
        {children ?? (
          <>
            <ToolCallTrigger>{icon}</ToolCallTrigger>
            <ToolCallBody />
          </>
        )}
      </div>
    </ToolCallContext.Provider>
  );
}
ToolCallRoot.displayName = "ToolCall.Root";

/** Props for `ToolCall.Trigger` — the header button. */
export interface ToolCallTriggerProps {
  /** Replace the default glyph. The canonical path (RFC 2980: a leaf renders its
   * default icon when childless; pass children to replace it). */
  children?: React.ReactNode;
  className?: string;
  /** React 19: ref is a regular prop. */
  ref?: React.Ref<HTMLButtonElement>;
}

/** The header row: tool icon + name + status badge + expand chevron. */
function ToolCallTrigger(
  { children, className, ref }: ToolCallTriggerProps,
): React.JSX.Element {
  const { tool, isExpanded, toggle } = useToolCall();
  return (
    <button
      ref={ref}
      type="button"
      onClick={toggle}
      className={cn(
        "group flex w-full items-center justify-between gap-3 text-left transition-colors hover:text-[var(--foreground)]",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        {children ?? <WrenchIcon className="size-3.5 shrink-0 text-[var(--foreground)]" />}
        <span className="min-w-0 truncate text-sm font-medium leading-tight text-[var(--foreground)]">
          {tool.toolName}
        </span>
        <ToolStatusBadge state={tool.state} />
      </div>
      <ChevronDownIcon
        className={cn(
          "size-3.5 shrink-0 text-[var(--faint)] transition-transform",
          isExpanded && "rotate-180",
        )}
      />
    </button>
  );
}
ToolCallTrigger.displayName = "ToolCall.Trigger";

/** The collapsible region below the trigger. Renders only when expanded. */
function ToolCallBody(
  { className, children, ref, ...props }:
    & React.HTMLAttributes<HTMLDivElement>
    & { ref?: React.Ref<HTMLDivElement> },
): React.JSX.Element | null {
  const { isExpanded } = useToolCall();
  if (!isExpanded) return null;
  return (
    <div {...props} ref={ref} className={cn("mt-3 border-t border-[var(--edge)] pt-3", className)}>
      {children ?? (
        <>
          <ToolCallInput />
          <ToolCallOutput />
          <ToolCallError />
        </>
      )}
    </div>
  );
}
ToolCallBody.displayName = "ToolCall.Body";

/** The `Parameters` block. Pass children to replace the highlighted JSON. */
function ToolCallInput(
  { className, children, ref, ...props }:
    & React.HTMLAttributes<HTMLDivElement>
    & { ref?: React.Ref<HTMLDivElement> },
): React.JSX.Element | null {
  const { tool } = useToolCall();
  if (tool.input === undefined) return null;
  return (
    <div {...props} ref={ref} className={cn("space-y-2 overflow-hidden", className)}>
      <h4 className="text-xs font-medium text-[var(--faint)]">
        Parameters
      </h4>
      <div className="rounded-[var(--radius-md)] bg-[var(--secondary)] p-3">
        {children ?? formatJsonWithHighlight(tool.input)}
      </div>
    </div>
  );
}
ToolCallInput.displayName = "ToolCall.Input";

/** The `Result` block. Pass children to replace the JSON / auto-table output. */
function ToolCallOutput(
  { className, children, ref, ...props }:
    & React.HTMLAttributes<HTMLDivElement>
    & { ref?: React.Ref<HTMLDivElement> },
): React.JSX.Element | null {
  const { tool, hasOutput } = useToolCall();
  if (!hasOutput) return null;
  const output = toChatJsonValue(tool.output, TOOL_VALUE_LIMITS);
  const tableOutput = renderOutputAsTable(output);
  return (
    <div
      {...props}
      ref={ref}
      className={cn(
        "mt-3 space-y-2 border-t border-[var(--edge)] pt-3",
        className,
      )}
    >
      <h4 className="text-xs font-medium text-[var(--faint)]">
        Result
      </h4>
      <div className="overflow-x-auto rounded-[var(--radius-md)] bg-[var(--secondary)] text-[var(--foreground)]">
        {children ?? tableOutput ?? (
          <div className="p-3">
            {formatJsonSnapshotWithHighlight(output)}
          </div>
        )}
      </div>
    </div>
  );
}
ToolCallOutput.displayName = "ToolCall.Output";

/** The error `Alert`. Renders only when the tool carries `errorText`. */
function ToolCallError(
  { className, ref, ...props }:
    & Omit<React.HTMLAttributes<HTMLDivElement>, "children">
    & { ref?: React.Ref<HTMLDivElement> },
): React.JSX.Element | null {
  const { tool } = useToolCall();
  if (!tool.errorText) return null;
  return (
    <div {...props} ref={ref} className={cn("mt-3 border-t border-[var(--edge)] pt-3", className)}>
      {/* A failed tool inside a transcript is a status, not an interruption. */}
      <Alert variant="error" role="status">
        <AlertIcon>
          <XCircleIcon className="size-4" />
        </AlertIcon>
        <AlertContent>{tool.errorText}</AlertContent>
      </Alert>
    </div>
  );
}
ToolCallError.displayName = "ToolCall.Error";

/**
 * ToolCall — render `<ToolCall tool={part} />` for the default plain line
 * (`variant="card"` for the full card). `invoke_agent` calls use a child-agent
 * card by default. Pass children to replace the default,
 * or compose `ToolCall.Trigger` / `Body` / `Input` / `Output` / `Error` for a
 * custom layout. Mirrors the `Message` compound: render it, or compose it.
 */
export const ToolCall = Object.assign(ToolCallRoot, {
  Root: ToolCallRoot,
  Trigger: ToolCallTrigger,
  Body: ToolCallBody,
  Input: ToolCallInput,
  Output: ToolCallOutput,
  Error: ToolCallError,
});

/**
 * Approve and Deny for a call waiting under `veryfront dev`, where the developer decides their own
 * calls. The card updates when the stream announces the decision; until then the buttons stay off once
 * the decision is saved, because the call can be decided only once.
 */
function DevApprovalButtons({ url }: { url: string }) {
  const [state, setState] = React.useState<"idle" | "sending" | "sent" | "failed">("idle");
  const decide = async (decision: "approve" | "deny") => {
    setState("sending");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision }),
        credentials: "same-origin",
      });
      setState(response.ok ? "sent" : "failed");
    } catch {
      setState("failed");
    }
  };
  const busy = state === "sending" || state === "sent";
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={busy} onClick={() => void decide("approve")}>
        Approve
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => void decide("deny")}
      >
        Deny
      </Button>
      <span className="text-xs">
        {state === "failed"
          ? "The decision was not saved. Try again."
          : state === "sent"
          ? "Decision saved."
          : "Local development: you approve your own calls."}
      </span>
    </div>
  );
}
