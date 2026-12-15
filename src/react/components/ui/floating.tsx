/**
 * Floating — shared Portal + fixed-positioning helper for the overlay
 * primitives (DropdownMenu, Popover, Select). Renders `children` into
 * the nearest Veryfront UI scope (or `document.body` when no scope exists),
 * positioned relative to `anchorRef`, so the surface escapes a primitive's
 * clipping container while retaining scoped design tokens. Anchors below the
 * trigger (flips above when it would overflow), clamps to the viewport, follows
 * scroll/resize, and dismisses on outside-click / `Escape`. A surface that fits
 * on neither side goes to the roomier one, and `--floating-available-height`
 * carries that room so the surface can cap its height and scroll.
 *
 * @module react/components/ui/floating
 */
import * as React from "react";
import { createPortal } from "react-dom";
import { UI_SCOPE_SELECTOR } from "./design-tokens.ts";
import { registerDismissableLayer } from "./dismissable-layer.ts";
import { focusFirst, focusWithoutScroll } from "./focus-management.ts";
import { composeRefs } from "./slot.tsx";
import { useIsomorphicLayoutEffect } from "./use-isomorphic-layout-effect.ts";

const VIEWPORT_PADDING_PX = 8;

export type FloatingDismissReason = "escape" | "pointer";

/** Custom property set on the surface: the room on its side of the anchor, in px. */
export const FLOATING_AVAILABLE_HEIGHT = "--floating-available-height";

// Warn once per session, not per render, when a surface opens unanchored.
let warnedMissingAnchor = false;

/** Props accepted by `<Floating>`. */
export interface FloatingProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Element the surface is positioned against (usually the trigger element). */
  anchorRef: React.RefObject<HTMLElement | null>;
  /** Current anchor value when the owner tracks callback-ref replacement. */
  anchorElement?: HTMLElement | null;
  open: boolean;
  /** Horizontal edge to align to, or `center` on the anchor. */
  align?: "start" | "center" | "end";
  /** Side of the anchor to open on when the surface fits there. */
  side?: "top" | "bottom";
  /** Called on outside-click or `Escape`. */
  onDismiss: (reason: FloatingDismissReason) => void;
  /** Give the surface at least the anchor's width (Select). */
  matchTriggerWidth?: boolean;
  /** Move focus into the surface after it is portalled. */
  initialFocus?: true | string;
  /** Focus target for Escape dismissal when the positioning anchor is a wrapper. */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  /** Consumer ref for the portalled surface node. */
  contentRef?: React.Ref<HTMLDivElement>;
}

/** Portal a positioned surface anchored to `anchorRef`. */
export function Floating({
  anchorRef,
  anchorElement,
  open,
  align = "start",
  side = "bottom",
  onDismiss,
  matchTriggerWidth,
  initialFocus,
  returnFocusRef,
  contentRef,
  style,
  children,
  ...rest
}: FloatingProps): React.ReactElement | null {
  const ref = React.useRef<HTMLDivElement>(null);
  const surfaceRef = React.useMemo(
    () => composeRefs<HTMLDivElement>(ref, contentRef),
    [contentRef],
  );
  const resolvedAnchor = anchorElement ?? anchorRef.current;
  // Portals have no server representation. Keep the server and the first
  // hydration render identical, then enable the portal after the component has
  // mounted in a browser. This also avoids touching `document` during SSR when
  // a surface starts open via `defaultOpen`.
  const [portalReady, setPortalReady] = React.useState(false);
  const [pos, setPos] = React.useState<React.CSSProperties>({
    position: "fixed",
    top: 0,
    left: 0,
    visibility: "hidden",
  });
  const [placedSide, setPlacedSide] = React.useState<"top" | "bottom">(side);

  // Stable ref for onDismiss so the layout effect doesn't tear down and
  // re-register all scroll/resize/pointer/key listeners on every parent render
  // when the caller passes an inline arrow. Without this, `pos` resets to
  // `visibility: hidden` on each re-registration, causing visible flicker.
  const onDismissRef = React.useRef(onDismiss);
  onDismissRef.current = onDismiss;

  React.useEffect(() => {
    setPortalReady(true);
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!open || !portalReady) return;
    const anchor = resolvedAnchor;
    if (!anchor) {
      if (!warnedMissingAnchor) {
        warnedMissingAnchor = true;
        console.warn(
          "[ui] Floating surface opened without an anchor element. " +
            "If the trigger uses asChild, its child must forward `ref` to a DOM node.",
        );
      }
      return;
    }
    const ownerDocument = anchor.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (!ownerWindow) return;

    /**
     * Place the surface. `natural` measures it without the cap from the last
     * placement: on open, and when its content changes, so grown content can move
     * it to the side with room. Lifting the cap resets scroll offsets inside the
     * surface, so a page scroll or resize keeps it on and measures the capped
     * height, which never exceeds the room on its side and so keeps that side.
     */
    const place = (natural: boolean) => {
      const a = anchor.getBoundingClientRect();
      const c = ref.current;
      if (!c) return;
      const cw = c.offsetWidth;
      const cap = natural ? c.style.getPropertyValue(FLOATING_AVAILABLE_HEIGHT) : "";
      if (cap) c.style.removeProperty(FLOATING_AVAILABLE_HEIGHT);
      const ch = c.offsetHeight;
      if (cap) c.style.setProperty(FLOATING_AVAILABLE_HEIGHT, cap);
      const vw = ownerWindow.innerWidth;
      const vh = ownerWindow.innerHeight;
      const isRtl = ownerWindow.getComputedStyle(anchor).direction === "rtl";
      let left = align === "center"
        ? a.left + a.width / 2 - cw / 2
        : (align === "end") !== isRtl
        ? a.right - cw
        : a.left;
      left = Math.max(
        VIEWPORT_PADDING_PX,
        Math.min(left, vw - cw - VIEWPORT_PADDING_PX),
      );
      const roomAbove = a.top - 2 * VIEWPORT_PADDING_PX;
      const roomBelow = vh - a.bottom - 2 * VIEWPORT_PADDING_PX;
      const fitsAbove = ch <= roomAbove;
      const fitsBelow = ch <= roomBelow;
      const placeAbove = side === "top"
        ? fitsAbove || (!fitsBelow && roomAbove > roomBelow)
        : !fitsBelow && (fitsAbove || roomAbove > roomBelow);
      const room = Math.max(0, placeAbove ? roomAbove : roomBelow);
      const top = placeAbove
        ? a.top - VIEWPORT_PADDING_PX - Math.min(ch, room)
        : a.bottom + VIEWPORT_PADDING_PX;
      setPlacedSide(placeAbove ? "top" : "bottom");
      setPos({
        position: "fixed",
        top,
        left,
        visibility: "visible",
        [FLOATING_AVAILABLE_HEIGHT]: `${room}px`,
        ...(matchTriggerWidth ? { minWidth: a.width } : null),
      } as React.CSSProperties);
    };
    const placeNatural = () => place(true);
    const update = () => place(false);
    // A scroll inside the surface (its own passage) does not move the anchor.
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof ownerWindow.Node && ref.current?.contains(target)) return;
      update();
    };
    placeNatural();
    // Re-measure on the next frame: when a menu mounts already-open
    // (`defaultOpen`), the first synchronous measurement can land before the
    // portalled surface has its final layout, leaving it stuck at the hidden
    // origin. A rAF re-run positions it once layout settles. Guarded because
    // `requestAnimationFrame` is browser-only (absent in test/SSR envs).
    const raf = typeof ownerWindow.requestAnimationFrame === "function"
      ? ownerWindow.requestAnimationFrame(placeNatural)
      : 0;
    ownerWindow.addEventListener("scroll", onScroll, true);
    ownerWindow.addEventListener("resize", update);
    // Content that changes while open re-places the surface: a resize (a late image), or new
    // content behind an unchanged cap (a pager), which a ResizeObserver would not see.
    const observers = ownerWindow as Window & {
      ResizeObserver?: typeof ResizeObserver;
      MutationObserver?: typeof MutationObserver;
    };
    const resizeObserver = observers.ResizeObserver ? new observers.ResizeObserver(update) : null;
    const mutationObserver = observers.MutationObserver
      ? new observers.MutationObserver(placeNatural)
      : null;
    if (ref.current) {
      resizeObserver?.observe(ref.current);
      mutationObserver?.observe(ref.current, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
    const onPointer = (e: MouseEvent) => {
      const t = e.target;
      if (!(t instanceof ownerWindow.Node)) return;
      if (
        ref.current && !ref.current.contains(t) &&
        !anchor.contains(t)
      ) onDismissRef.current("pointer");
    };
    const unregisterDismissableLayer = registerDismissableLayer(
      ownerDocument,
      () => ref.current,
      () => {
        onDismissRef.current("escape");
        queueMicrotask(() => {
          const focusTarget = returnFocusRef?.current ?? anchor;
          if (focusTarget.isConnected) focusWithoutScroll(focusTarget);
        });
      },
    );
    ownerDocument.addEventListener("mousedown", onPointer);
    return () => {
      if (raf) ownerWindow.cancelAnimationFrame(raf);
      ownerWindow.removeEventListener("scroll", onScroll, true);
      ownerWindow.removeEventListener("resize", update);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      ownerDocument.removeEventListener("mousedown", onPointer);
      unregisterDismissableLayer();
    };
  }, [open, portalReady, align, side, matchTriggerWidth, resolvedAnchor, returnFocusRef]);

  useIsomorphicLayoutEffect(() => {
    if (!open || !portalReady || !initialFocus) return;
    const surface = ref.current;
    if (!surface) return;
    const target = initialFocus === true
      ? undefined
      : surface.querySelector<HTMLElement>(initialFocus);
    if (target) focusWithoutScroll(target);
    else focusFirst(surface);
  }, [initialFocus, open, portalReady]);

  if (!open || !portalReady) return null;
  // Portal into the nearest scope root rather than <body>: the design tokens are
  // scoped to `[data-vf-ui]` / `[data-vf-chat]`, so a surface under <body> would
  // resolve every `var(--…)` to nothing (transparent background, wrong text
  // color). The root still sits above the composer's `overflow-hidden`, so we
  // keep the clipping escape while staying inside the token scope.
  const anchor = resolvedAnchor;
  const ownerDocument = anchor?.ownerDocument;
  if (!anchor || !ownerDocument) return null;
  const container = anchor.closest<HTMLElement>("[data-vf-modal-content]") ??
    anchor.closest<HTMLElement>(UI_SCOPE_SELECTOR) ?? ownerDocument.body;
  return createPortal(
    <div ref={surfaceRef} data-side={placedSide} style={{ ...pos, ...style }} {...rest}>
      {children}
    </div>,
    container,
  );
}
