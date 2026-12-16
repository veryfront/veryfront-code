/**
 * ErrorBanner — Inline error display with optional retry action.
 *
 * @module react/components/chat/composition/error-banner
 */

import * as React from "react";
import { cn } from "../../theme.ts";
import { AlertTriangleIcon } from "../../../ui/icons/index.ts";
import { Alert, AlertContent, AlertIcon } from "../../../ui/alert.tsx";
import { Button } from "../../../ui/button.tsx";

/** Props accepted by error banner. */
export interface ErrorBannerProps {
  error: Error;
  onRetry?: () => void;
  className?: string;
  /**
   * Override the leading glyph. Defaults to the built-in warning triangle.
   *
   * Behavior change: this used to render inside the retry button. It now fills
   * the alert's leading icon slot, and the retry button is label-only. Move a
   * button glyph into `retryLabel` to keep it on the button.
   */
  icon?: React.ReactNode;
  /** Label for the retry button. Defaults to "Try again" (was "Retry"). */
  retryLabel?: string;
  /**
   * Where the notice sits. `"standalone"` (the default) keeps the centred,
   * padded column for a notice placed between the transcript and the composer.
   * `"inline"` brings no layout: the notice is one line inside a column that
   * already has its own width and padding, as `ChatMessageList` draws it.
   *
   * @default "standalone"
   */
  layout?: "standalone" | "inline";

  /** React 19: ref is a regular prop. */
  ref?: React.Ref<HTMLDivElement>;
}

/**
 * Render error banner. Mirrors Studio's failed-turn notice: no box, a line of
 * soft text with a leading triangle, and the retry inline at the end of the
 * message as a medium-weight text button. Placed on its own it keeps a centred,
 * padded column; `ChatMessageList` draws it `inline` after the last message
 * when given `error`.
 */
export function ErrorBanner(
  {
    error,
    onRetry,
    className,
    icon,
    retryLabel = "Try again",
    layout = "standalone",
    ref,
  }: ErrorBannerProps,
): React.ReactElement {
  const inline = layout === "inline";
  const notice = (
    <Alert
      ref={inline ? ref : undefined}
      variant="text"
      role="alert"
      className={inline ? className : undefined}
    >
      <AlertIcon>{icon ?? <AlertTriangleIcon className="size-4" />}</AlertIcon>
      <AlertContent>
        {error.message}
        {onRetry && (
          <>
            {" "}
            <Button
              variant="text"
              className="align-baseline font-medium !text-[length:inherit]"
              onClick={onRetry}
            >
              {retryLabel}
            </Button>
          </>
        )}
      </AlertContent>
    </Alert>
  );
  if (inline) return notice;
  return (
    <div ref={ref} className={cn("w-full max-w-[850px] mx-auto px-9 pb-6", className)}>
      {notice}
    </div>
  );
}
ErrorBanner.displayName = "ErrorBanner";
