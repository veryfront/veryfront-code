/**
 * ToolStep — one plain line for a tool call: a glyph and a sentence.
 *
 * The row a reader sees on a deployed chat page ("Searched knowledge"), and
 * the row the skill tools have always used. Running shimmers the label and
 * pulses the glyph; done shows a check; failed a cross; stopped freezes.
 *
 * @module react/components/chat/components/tool-step
 */

import * as React from "react";
import { cn } from "../../theme.ts";
import { cva } from "../../../ui/cva.ts";
import { Shimmer } from "../../../ui/shimmer.tsx";
import { CheckIcon, WrenchIcon, XCircleIcon } from "../../../ui/icons/index.ts";
import type { ToolStepPhase } from "../utils/tool-step-label.ts";

/** Row chrome — mirrors Studio's `ChatTool`: 14px text, soft, single-line. */
const toolStepRow = cva(
  "flex min-w-0 items-center gap-2 truncate text-sm text-[var(--foreground)]",
);

/** Props accepted by {@link ToolStep}. */
export interface ToolStepProps {
  /** The sentence the row shows, e.g. "Searched knowledge". */
  label: string;
  /** @default "done" */
  phase?: ToolStepPhase;
  /** Glyph while running or stopped. @default a wrench */
  icon?: React.ReactElement<{ className?: string }>;
  className?: string;
}

/** Render one tool call as a single line. */
export function ToolStep({
  label,
  phase = "done",
  icon,
  className,
}: ToolStepProps): React.JSX.Element {
  const isRunning = phase === "running";
  const glyphClassName = "size-3.5! shrink-0";
  const glyph = phase === "done"
    ? <CheckIcon className={glyphClassName} />
    : phase === "failed"
    ? <XCircleIcon className={glyphClassName} />
    : React.cloneElement(icon ?? <WrenchIcon />, {
      className: cn(glyphClassName, isRunning && "animate-pulse"),
    });

  return (
    <p className={cn(toolStepRow(), className)}>
      {glyph}
      {isRunning
        ? (
          <Shimmer as="span" duration={1} className="min-w-0 truncate">
            {label}
          </Shimmer>
        )
        : <span className="min-w-0 truncate">{label}</span>}
    </p>
  );
}
