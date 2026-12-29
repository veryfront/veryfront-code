/**
 * ChatInput.Attach — the composer's `+` attachment control.
 *
 * Split out of `chat-composer.tsx` so the composer stays under its LOC ceiling.
 * `+` opens a portalled "More" menu, as Studio's `PromptForm` does, with
 * "Attach files" first, even when that is its only item.
 *
 * @module react/components/chat/composition/chat-input-attach
 */

import * as React from "react";
import { FileTextIcon, PaperclipIcon, PlusIcon } from "../../../ui/icons/index.ts";
import { Button } from "../../../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu.tsx";
import { useChatInputContext } from "../contexts/composer-context.tsx";
import type { ChatInputAttachProps } from "./chat-composer.types.ts";

/**
 * Attachment `+` control: a portalled "More" menu (Studio `PromptForm`'s `+`)
 * with "Attach files" and, when `onSelectAttachment` is set, "Select document".
 */
export function ChatInputAttach(
  { children, onClick, ref }: ChatInputAttachProps,
): React.ReactElement | null {
  const c = useChatInputContext();
  if (!c.onAttach && !c.onSelectAttachment) return null;

  const openDialog = () => c.onOpenAttachmentPicker?.();
  const runUpload = (event: React.MouseEvent<HTMLButtonElement>) =>
    onClick ? onClick(event, openDialog) : openDialog();

  return (
    <ChatInputAttachMenu runUpload={runUpload} ref={ref}>
      {children}
    </ChatInputAttachMenu>
  );
}

/** The `+` menu. Split from `ChatInputAttach` so its open state lives here. */
function ChatInputAttachMenu(
  { children, runUpload, ref }: {
    children?: React.ReactNode;
    runUpload: (event: React.MouseEvent<HTMLButtonElement>) => void;
    ref?: React.Ref<HTMLDivElement>;
  },
): React.ReactElement {
  const c = useChatInputContext();
  const [menuOpen, setMenuOpen] = React.useState(false);

  return (
    <div ref={ref} className="relative flex shrink-0 items-center">
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="icon-tertiary"
            on="card"
            size="icon-default"
            aria-label="More"
            className="shrink-0"
          >
            {children ?? <PlusIcon />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {c.onAttach && (
            <DropdownMenuItem onSelect={runUpload}>
              <PaperclipIcon />
              Attach files
            </DropdownMenuItem>
          )}
          {c.onSelectAttachment && (
            <DropdownMenuItem onSelect={c.onSelectAttachment}>
              <FileTextIcon />
              Select document
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
