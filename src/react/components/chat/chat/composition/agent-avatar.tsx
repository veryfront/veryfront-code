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
  const [failed, setFailed] = React.useState(false);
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
        onError={() => setFailed(true)}
      />
    );
  }

  // An agent without a picture wears its dot face, as in Studio: never a
  // person's initial.
  if (name?.trim()) {
    return <AgentFace name={name} className={base} />;
  }

  return <ModelAvatar model={model} className={className} />;
}
