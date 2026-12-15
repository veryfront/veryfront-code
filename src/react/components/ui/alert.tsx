/**
 * Alert — soft-fill status callout, forked dependency-light from Veryfront
 * Studio's `Alert`. Like Studio, every variant is the same tan notice
 * (`--alert-info-bg`, no border): red is too strong for a banner, so a failure
 * reads as a neutral notice and the icon and copy carry the severity. The
 * variant stays so intent is explicit and the look can change in one place.
 *
 * @module react/components/ui/alert
 */
import * as React from "react";
import { cx as cn } from "./cva.ts";

const alertVariants = {
  default: "bg-[var(--alert-info-bg)]",
  warning: "bg-[var(--alert-info-bg)]",
  error: "bg-[var(--alert-info-bg)]",
  success: "bg-[var(--alert-info-bg)]",
} as const;

/** Props accepted by `<Alert>`. */
export interface AlertProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Colour scheme. @default "default" */
  variant?: keyof typeof alertVariants;
}

export function Alert({
  children,
  className,
  variant = "default",
  ...props
}: AlertProps): React.ReactElement {
  return (
    <div
      className={cn(
        // 14px: Inter renders larger than Studio's Söhne, so `vf-type-base`
        // (16px) reads too big here — step down to `text-sm`.
        "flex items-center gap-3 rounded-md px-4 py-2.5 text-sm text-[var(--foreground)]",
        alertVariants[variant],
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

/** Leading icon slot for `<Alert>` (size-4 recommended). */
export function AlertIcon({
  children,
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.ReactElement {
  return (
    <div
      className={cn(
        "shrink-0 text-[var(--foreground)]",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

/** Message body for `<Alert>`. */
export function AlertContent({
  children,
  className,
  ...props
}: React.HTMLAttributes<HTMLParagraphElement>): React.ReactElement {
  return (
    <p
      className={cn(
        "flex-1 text-sm text-[var(--foreground)]",
        className,
      )}
      {...props}
    >
      {children}
    </p>
  );
}

/** Trailing action slot for `<Alert>` (button or link). */
export function AlertAction({
  children,
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.ReactElement {
  return (
    <div
      className={cn("-my-1 -mr-1 flex shrink-0 items-center", className)}
      {...props}
    >
      {children}
    </div>
  );
}
