import { getToolApproval } from "../utils/tool-approval.ts";
import { isToolPart } from "../utils/message-parts.ts";
/**
 * WorkingStatus — the foot of a turn while the agent works, in words, never a
 * count. Before the first step it says "Thinking..."; once a step runs, the
 * step's own line is the status and this stays empty. When 15 seconds pass
 * with nothing new, it says "Still working...".
 *
 * The 15 seconds run in CSS (`vf-thinking` / `vf-still-working` in the
 * design-token animation CSS): it renders once per change in the turn, keyed by
 * {@link getWorkingStatus}, so nothing re-renders to time it.
 *
 * @module react/components/chat/components/working-status
 */

import * as React from "react";
import type { ChatMessage } from "#veryfront/agent/react";
import { cn } from "../../theme.ts";
import { Shimmer } from "../../../ui/shimmer.tsx";
import { groupPartsInOrder } from "../utils/message-parts.ts";

/**
 * `waiting`: no step yet ("Thinking...", then "Still working...").
 * `quiet`: a step is on screen (nothing, then "Still working...").
 */
export type WorkingStatusPhase = "waiting" | "quiet";

/** Props accepted by {@link WorkingStatus}. */
export interface WorkingStatusProps {
  phase: WorkingStatusPhase;
  className?: string;
}

/** Render the turn's working status. */
export function WorkingStatus({ phase, className }: WorkingStatusProps): React.JSX.Element {
  return (
    <p role="status" className={cn("text-sm", className)}>
      {phase === "waiting" && (
        <span className="vf-thinking">
          <Shimmer duration={1.5}>Thinking...</Shimmer>
        </span>
      )}
      <span className="vf-still-working">
        <Shimmer duration={1.5}>Still working...</Shimmer>
      </span>
    </p>
  );
}

/** Step boundaries carry no content; they don't count as something on screen. */
const STEP_MARKERS = new Set(["step-start", "step-end"]);

/** What the foot of a working turn shows, and the key that restarts its 15 seconds. */
export interface WorkingStatusState {
  phase: WorkingStatusPhase;
  key: string;
  /** The assistant message the status belongs under; absent before the turn's message exists. */
  messageId?: string;
}

/** A number per message object: the stream hands over a new one on every update. */
const revisions = new WeakMap<ChatMessage, number>();
let lastRevision = 0;
function revisionOf(message: ChatMessage): number {
  let revision = revisions.get(message);
  if (revision === undefined) {
    revision = ++lastRevision;
    revisions.set(message, revision);
  }
  return revision;
}

/** Whether answer or thinking words are streaming: they are the status then. */
function isStreamingWords(parts: readonly ChatMessage["parts"][number][]): boolean {
  const last = parts[parts.length - 1];
  return parts.some((part) => {
    if (part.type !== "text" && part.type !== "reasoning") return false;
    const state = "state" in part ? part.state : undefined;
    // A part without a state predates streaming states: trust it when it's last.
    return state === undefined ? part === last : state === "streaming";
  });
}

/** The streamed state, widened: AI SDK parts carry states the protocol type does not list. */
function stateOf(part: ChatMessage["parts"][number]): string | undefined {
  const state: unknown = "state" in part ? part.state : undefined;
  return typeof state === "string" ? state : undefined;
}

/**
 * Read the working status from the streaming message, falling back to the last
 * transcript message when no matching id is supplied. `null` while words stream (the
 * answer or the thinking block is the status then) and while a call waits on
 * the user's approval. The key changes with every update to the turn, so the
 * 15 quiet seconds restart on any progress, a child agent's included.
 */
export function getWorkingStatus(
  messages: readonly ChatMessage[],
  streamingMessageId?: string | null,
): WorkingStatusState | null {
  const last = messages[messages.length - 1];
  const streaming = streamingMessageId
    ? messages.find((message) => message.id === streamingMessageId && message.role === "assistant")
    : undefined;
  const turn = streaming ?? (last?.role === "assistant" ? last : undefined);
  const parts = (turn?.parts ?? []).filter((part) => !STEP_MARKERS.has(part.type));
  if (isStreamingWords(parts)) return null;
  // A call paused on the user's approval says "… needs approval" and holds
  // still: nothing works until they answer.
  if (
    parts.some((part) =>
      stateOf(part) === "approval-requested" ||
      (isToolPart(part) && getToolApproval(part, parts)?.status === "open")
    )
  ) return null;

  const turnId = turn?.id ?? `after-${last?.id ?? "none"}`;
  // Thinking until something shows: read what the transcript renders, not the
  // raw parts (runtime context, empty thoughts and step markers show nothing).
  const shown = groupPartsInOrder(parts);
  if (shown.length === 0) {
    return { phase: "waiting", key: `${turnId}-waiting`, messageId: turn?.id };
  }
  return { phase: "quiet", key: `${turnId}-${revisionOf(turn!)}`, messageId: turn?.id };
}
