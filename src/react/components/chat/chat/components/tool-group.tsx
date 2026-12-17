/**
 * ToolGroup — a run of consecutive tool calls folded into one line.
 *
 * An agent that searches, reads and searches again shows one row ("Searched
 * knowledge, read file · 3") instead of a stack of cards burying the answer.
 * The row says what's in progress while the calls run, and opens to each call:
 * a plain line in production, the full card in development.
 *
 * @module react/components/chat/components/tool-group
 */

import * as React from "react";
import type { ChatDynamicToolPart, ChatToolPart } from "#veryfront/agent/react";
import { cn } from "../../theme.ts";
import { ChevronDownIcon } from "../../../ui/icons/index.ts";
import type { PartGroup } from "../utils/message-parts.ts";
import { getToolGroupStep } from "../utils/tool-step-label.ts";
import { ToolStep } from "./tool-step.tsx";
import { isCombinableToolCall, ToolCall } from "./tool-ui.tsx";

type ToolPart = ChatToolPart | ChatDynamicToolPart;

/** Props accepted by {@link ToolGroup}. */
export interface ToolGroupProps {
  /** The consecutive calls, in order. */
  tools: ToolPart[];
  className?: string;
}

/** Render a run of tool calls as one collapsed row that opens to each call. */
export function ToolGroup({ tools, className }: ToolGroupProps): React.JSX.Element {
  const [isOpen, setIsOpen] = React.useState(false);
  const { label, phase } = getToolGroupStep(tools);
  const callsId = React.useId();

  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      <button
        type="button"
        aria-expanded={isOpen}
        aria-controls={isOpen ? callsId : undefined}
        onClick={() => setIsOpen((open) => !open)}
        className="group flex min-w-0 items-center gap-1.5 text-left"
      >
        <ToolStep as="span" label={label} phase={phase} />
        <ChevronDownIcon
          className={cn(
            "size-3.5 shrink-0 text-[var(--faint)] transition-transform",
            isOpen && "rotate-180",
          )}
        />
      </button>
      {isOpen && (
        <div id={callsId} className="ml-5.5 flex min-w-0 flex-col gap-2">
          {tools.map((tool) => <ToolCall key={tool.toolCallId} tool={tool} />)}
        </div>
      )}
    </div>
  );
}

/** One item of the default message body: a part as it is, or a run of tool calls. */
export type MessageBodyItem =
  | { type: "part"; group: PartGroup; index: number }
  | { type: "tools"; tools: ToolPart[]; index: number };

/**
 * Fold every run of two or more consecutive combinable tool calls into one
 * item. A step marker that renders nothing (a single-step answer) doesn't
 * break a run; text, reasoning, files, child-agent and Connect cards do.
 */
export function combineToolRuns(parts: PartGroup[], stepCount: number): MessageBodyItem[] {
  const items: MessageBodyItem[] = [];
  let run: { tools: ToolPart[]; index: number; skipped: MessageBodyItem[] } | undefined;

  const flush = () => {
    if (!run) return;
    if (run.tools.length > 1) {
      items.push({ type: "tools", tools: run.tools, index: run.index });
    } else {
      items.push({
        type: "part",
        group: { type: "tool", tool: run.tools[0]! },
        index: run.index,
      });
      items.push(...run.skipped);
    }
    run = undefined;
  };

  parts.forEach((group, index) => {
    if (group.type === "tool" && isCombinableToolCall(group.tool)) {
      if (run) run.tools.push(group.tool);
      else run = { tools: [group.tool], index, skipped: [] };
      return;
    }
    if (run && group.type === "step" && stepCount <= 1) {
      run.skipped.push({ type: "part", group, index });
      return;
    }
    flush();
    items.push({ type: "part", group, index });
  });
  flush();
  return items;
}
