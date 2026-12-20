/**
 * Textarea — ported 1:1 from Veryfront Studio, semantic classes remapped to
 * veryfront's `[var(--token)]` vocabulary.
 *
 * @module react/components/ui/textarea
 */
import * as React from "react";
import { cx as cn } from "./cva.ts";
import { cva, type VariantProps } from "./cva.ts";

const textareaVariants = cva(
  [
    "flex w-full text-[var(--foreground)]",
    "placeholder:text-[var(--input-placeholder)]",
    "transition-[background-color,box-shadow,border-color] duration-150 ease-in",
    "focus-visible:outline-none",
    "disabled:cursor-not-allowed disabled:opacity-50",
    "resize-none",
    "rounded-md bg-[var(--input-bg)] border border-[var(--background)] dark:border-transparent",
    // The 3:1 graphic hue - see `input.tsx`.
    "data-[invalid=true]:border-[var(--status-error-graphic)]",
  ],
  {
    variants: {
      size: {
        default: "min-h-32 md:min-h-28 px-4 py-3 text-base",
        sm: "min-h-20 px-3 py-2 text-base",
      },
    },
    defaultVariants: {
      size: "default",
    },
  },
);

/** Props accepted by `<Textarea>`. */
export interface TextareaProps
  extends Omit<React.ComponentProps<"textarea">, "size">, VariantProps<typeof textareaVariants> {
  ref?: React.Ref<HTMLTextAreaElement>;
}

/** Render a textarea. */
export function Textarea(
  { className, size, ref, ...props }: TextareaProps,
): React.ReactElement {
  return (
    <textarea
      className={cn(textareaVariants({ size }), className)}
      ref={ref}
      {...props}
    />
  );
}

export { textareaVariants };
