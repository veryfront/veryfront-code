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

  /** React 19: ref is a regular prop. */
  ref?: React.Ref<HTMLDivElement>;
}

/**
 * Render error banner. Mirrors Studio's failed-turn notice: no box, a line of
 * soft text with a leading triangle, and the retry inline at the end of the
 * message as a medium-weight text button.
 */
export function ErrorBanner(
  { error, onRetry, className, icon, retryLabel = "Try again", ref }: ErrorBannerProps,
): React.ReactElement {
  return (
    <div ref={ref} className={cn("w-full max-w-[850px] mx-auto px-9 pb-3", className)}>
      <Alert variant="text" role="alert">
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
    </div>
  );
}
ErrorBanner.displayName = "ErrorBanner";
