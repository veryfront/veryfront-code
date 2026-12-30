/**
 * Agent Avatar — Source-defined agent identity for chat messages.
 *
 * @module react/components/chat/composition/agent-avatar
 */

import * as React from "react";
import { cn } from "../../theme.ts";
import { AgentFace } from "./agent-face.tsx";
import { ModelAvatar } from "./model-avatar.tsx";

/** Props accepted by agent avatar. */
export interface AgentAvatarProps {
  name?: string;
  avatarUrl?: string;
  model?: string;
  className?: string;
}

/**
 * Render agent avatar: its picture, else its dot face, else the model's
 * identity when there is no agent name.
 */
export function AgentAvatar(
  { name, avatarUrl, model, className }: AgentAvatarProps,
): React.ReactElement {
  // Remember which picture failed, not just that one did, so a new URL is
  // tried again without a remount.
  const [failedUrl, setFailedUrl] = React.useState<string>();
  const failed = avatarUrl !== undefined && avatarUrl === failedUrl;
  // `cn` does not merge Tailwind classes, so a caller's size replaces the default
  // rather than competing with it.
  const base = cn(
    "shrink-0 rounded-full flex items-center justify-center overflow-hidden",
    /(^|\s)size-/.test(className ?? "") ? undefined : "size-8",
    className,
  );

  if (avatarUrl && !failed) {
    return (
      <img
        src={avatarUrl}
        alt=""
        aria-hidden="true"
        className={cn(base, "object-cover")}
        onError={() => setFailedUrl(avatarUrl)}
      />
    );
  }

  // An agent without a picture wears its dot face, as in Studio: never a
  // person's initial. The size sits on a wrapper the face fills, so a parent's
  // `[&_svg]:size-*` (Pill, CommandItem) cannot shrink it below a picture.
  if (name?.trim()) {
    return (
      <span className={base}>
        <AgentFace name={name} />
      </span>
    );
  }

  return <ModelAvatar model={model} className={className} />;
}
