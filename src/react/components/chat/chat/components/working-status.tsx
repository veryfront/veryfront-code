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
    <p role="status" className={cn("-mt-3 text-sm", className)}>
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
}

/**
 * Read the working status off the transcript. `null` while words stream (the
 * answer or the thinking block is the status then) and while a call waits on
 * the user's approval.
 */
export function getWorkingStatus(messages: readonly ChatMessage[]): WorkingStatusState | null {
  const last = messages[messages.length - 1];
  const turn = last?.role === "assistant" ? last : undefined;
  const parts = (turn?.parts ?? []).filter((part) => !STEP_MARKERS.has(part.type));
  const lastPart = parts[parts.length - 1];
  if (lastPart?.type === "text" || lastPart?.type === "reasoning") return null;

  const turnId = turn?.id ?? `after-${last?.id ?? "none"}`;
  if (!lastPart) return { phase: "waiting", key: `${turnId}-waiting` };
  const state = "state" in lastPart ? String(lastPart.state) : "";
  // A call paused on the user's approval says "… needs approval" and holds
  // still: nothing works until they answer.
  if (state === "approval-requested") return null;
  return { phase: "quiet", key: `${turnId}-${parts.length}-${state}` };
}
