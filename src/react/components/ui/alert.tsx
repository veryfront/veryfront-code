/**
 * Alert — soft-fill status callout, forked dependency-light from Veryfront
 * Studio's `Alert`. Like Studio, every variant is the same tan notice
 * (`--alert-info-bg`, no border): red is too strong for a banner, so a failure
 * reads as a neutral notice and the icon and copy carry the severity. The
 * variant stays so intent is explicit, the look can change in one place, and
 * the live-region role follows it (`alert` for `error` and `warning`).
 *
 * @module react/components/ui/alert
 */
import * as React from "react";
import { cx as cn } from "./cva.ts";

// `cx` doesn't merge Tailwind classes, so the surface (fill, padding, radius,
// colour) lives in the variant, never in the shared base.
const boxed = "gap-3 rounded-md px-4 py-2.5 bg-[var(--alert-info-bg)] text-[var(--foreground)]";
const alertVariants = {
  default: boxed,
  warning: boxed,
  error: boxed,
  success: boxed,
  // No surface at all: a line of soft text in the flow, for a notice that should
  // not interrupt (a failed chat turn). Its action goes inline at the end of the
  // message as a medium-weight `text` button, not in `AlertAction`.
  text: "gap-2 bg-transparent text-[var(--soft)]",
} as const;

// Every boxed variant looks the same, so the variant also sets the live-region
// role: assistive technology hears a failure or warning as an alert and the
// rest as a status. A `role` prop overrides it.
const alertRoles: Record<keyof typeof alertVariants, "alert" | "status"> = {
  default: "status",
  warning: "alert",
  error: "alert",
  success: "status",
  text: "status",
};

/** Props accepted by `<Alert>`. */
export interface AlertProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Colour scheme. @default "default" */
  variant?: keyof typeof alertVariants;
  /** React 19: ref is a regular prop. */
  ref?: React.Ref<HTMLDivElement>;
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
        "group flex items-center text-sm",
        alertVariants[variant],
        className,
      )}
      data-alert-tone={variant}
      role={alertRoles[variant]}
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
        "shrink-0 text-[var(--foreground)] group-data-[alert-tone=text]:text-[var(--soft)]",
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
        "flex-1 text-sm text-[var(--foreground)] group-data-[alert-tone=text]:text-[var(--soft)]",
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
