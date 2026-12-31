/**
 * AnchoredRoot supplies the positioning wrapper for this adapter only.
 * Other popover engines can anchor directly on the trigger.
 *
 * @module react/components/ui/adapter/builtin/popover
 */
import { createAnchoredSurfaceParts } from "../../anchored-surface.tsx";
import type { PopoverParts } from "../contract.ts";

// Keep a separate context so closing a nested menu leaves the popover open.
const parts = createAnchoredSurfaceParts();

export const builtinPopover: PopoverParts = {
  Root: parts.AnchoredRoot,
  // `haspopup` is a builtin-machinery concern (Popover vs Menu differ only
  // here), so the builtin trigger supplies it and the skin stays engine-neutral.
  Trigger: (props) => <parts.AnchoredTrigger haspopup="dialog" {...props} />,
  // Already portals via `Floating` into the nearest `[data-vf-ui]`/`[data-vf-chat]`
  // token scope. The skin passes the contract-level initial-focus default.
  Content: (props) => <parts.AnchoredContent {...props} />,
};
