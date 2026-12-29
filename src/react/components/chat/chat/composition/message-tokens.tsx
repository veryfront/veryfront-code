/**
 * Message Tokens — the token-usage popover under a reply (Studio
 * `ChatTokenUsage`, tightened).
 *
 * @module react/components/chat/composition/message-tokens
 */

import * as React from "react";
import type { ChatMessage } from "#veryfront/agent/react";
import { cn } from "../../theme.ts";
import { useMessageContext } from "../contexts/message-context.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../../ui/popover.tsx";
import { metadataString } from "./message-header.tsx";

interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

/** Compact token count — `726`, `79.8k`. */
function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function readUsage(metadata: ChatMessage["metadata"]): TokenUsage | undefined {
  const usage = metadata?.usage;
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" ? v : undefined);
  return {
    inputTokens: num(u.inputTokens),
    outputTokens: num(u.outputTokens),
    reasoningTokens: num(u.reasoningTokens),
  };
}

/** One row in the token usage breakdown. */
export interface TokenRowProps {
  label: string;
  value: string;
  bold?: boolean;
}

/** Props accepted by `Message.Tokens`. */
export interface MessageTokensProps {
  className?: string;
  /** Override how each breakdown row renders (Model / Input / Output / Total). */
  renderItem?: (options: { item: TokenRowProps; index: number }) => React.ReactNode;
}

function TokenRow({ label, value, bold }: TokenRowProps): React.ReactElement {
  return (
    <div className="flex items-center justify-between gap-6 text-sm">
      <span className="text-[var(--faint)]">{label}</span>
      <span
        className={cn(
          "tabular-nums",
          bold ? "font-semibold" : "text-[var(--foreground)]",
        )}
      >
        {value}
      </span>
    </div>
  );
}

/**
 * Token-usage popover. A subtle total count in the message footer opens a
 * breakdown (Model · Input · Output · Total). Tightened vs Studio's
 * `ChatTokenUsage` (smaller title, tighter rows, clearer hierarchy) and drops
 * the "Credits used" row (not relevant to open-source chat). Renders nothing
 * when the message carries no usage metadata.
 */
export function MessageTokens(
  { className, renderItem }: MessageTokensProps,
): React.ReactElement | null {
  const { message, role } = useMessageContext();
  const [open, setOpen] = React.useState(false);
  if (role === "user") return null;

  const usage = readUsage(message.metadata);
  const input = usage?.inputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  const reasoning = usage?.reasoningTokens ?? 0;
  const total = input + output + reasoning;
  if (total === 0) return null;

  const model = metadataString(message.metadata, "model");
  const rows: TokenRowProps[] = [
    ...(model ? [{ label: "Model", value: model }] : []),
    { label: "Input", value: formatTokens(input) },
    { label: "Output", value: formatTokens(output) },
    { label: "Total", value: formatTokens(total), bold: true },
  ];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex items-center rounded-full px-2 h-7 text-xs tabular-nums text-[var(--faint)] transition-all hover:bg-[var(--tertiary)] hover:text-[var(--foreground)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--edge-medium)]",
            // Hidden until the message is hovered — matching the action
            // buttons — but stays visible while its popover is open.
            "opacity-0 transition-opacity group-hover/msg:opacity-100 group-focus-within/msg:opacity-100",
            open && "opacity-100",
            className,
          )}
          aria-label={`Token usage: ${total} total`}
        >
          {formatTokens(total)}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="min-w-[200px] rounded-lg p-3"
      >
        <p className="mb-2 text-xs font-medium text-[var(--faint)]">
          Token usage
        </p>
        <div className="flex flex-col gap-1.5">
          {rows.map((row, index) =>
            renderItem
              ? <React.Fragment key={row.label}>{renderItem({ item: row, index })}</React.Fragment>
              : <TokenRow key={row.label} {...row} />
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
MessageTokens.displayName = "Message.Tokens";
