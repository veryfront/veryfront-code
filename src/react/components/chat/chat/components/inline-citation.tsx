import * as React from "react";
import { createPortal } from "react-dom";
import { createStrictContext } from "../../../create-strict-context.ts";
import { useIsomorphicLayoutEffect } from "../../../ui/use-isomorphic-layout-effect.ts";
import { UI_SCOPE_SELECTOR } from "../../../ui/design-tokens.ts";
import { registerDismissableLayer } from "../../../ui/dismissable-layer.ts";
import type { Source } from "./sources.tsx";
import { cn } from "../../theme.ts";

/** Props accepted by inline citation. */
export interface InlineCitationProps {
  index: number;
  source?: Source;
  /**
   * Every passage this marker cites. The card pages through them, starting
   * with the first. Takes precedence over `source`.
   */
  sources?: Source[];
  /**
   * Words the answer quotes from the cited passages. Each one found verbatim
   * in a passage is highlighted in the card.
   */
  quotes?: string[];
  className?: string;
  onClick?: (index: number) => void;
  /** Compose the trigger and hover card. */
  children?: React.ReactNode;
}

/** Where the open card sits: above or below the marker, or a bottom sheet on a phone. */
type CardPlacement = "above" | "below" | "sheet";

interface InlineCitationContextValue {
  index: number;
  sources: Source[];
  quotes: string[];
  /** The passage the card shows. */
  active: number;
  setActive: (index: number) => void;
  triggerClasses?: string;
  onCitationClick?: (index: number) => void;
  cardVisible: boolean;
  cardStyle: React.CSSProperties;
  placement: CardPlacement;
  /** Where the open card is portalled, so no stacking context around the answer covers it. */
  portalContainer: HTMLElement | null;
  show: () => void;
  hide: () => void;
  /** Open the card and keep it open until a second click, Escape or a click outside. */
  toggle: () => void;
  setTriggerRef: (node: HTMLButtonElement | null) => void;
  setCardRef: (node: HTMLDivElement | null) => void;
}

const [InlineCitationContext, useInlineCitation] = createStrictContext<InlineCitationContextValue>(
  "InlineCitation parts",
  "an InlineCitation",
);

/** Below this viewport width the card opens as a bottom sheet. */
const SHEET_MAX_WIDTH_PX = 640;
const VIEWPORT_PADDING_PX = 8;

/** `p. 52`, or `p. 52, 53` when the cited passages span pages; `null` without pages. */
function formatCitationPages(sources: Source[]): string | null {
  const pages = [
    ...new Set(sources.map((source) => source.page).filter((page) => page != null)),
  ];
  return pages.length > 0 ? `p. ${pages.join(", ")}` : null;
}

// Curly quotes and apostrophes become straight ones, one character for one, so
// indices in the normalized text are indices in the original.
function normalizeQuotes(text: string): string {
  return text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
}

/**
 * Split a passage into plain text and the `quotes` it contains verbatim.
 * A quote's trailing punctuation is ignored when the passage goes on differently.
 */
function highlightQuotes(
  passage: string,
  quotes: string[],
): Array<{ text: string; quoted: boolean }> {
  const haystack = normalizeQuotes(passage);
  const ranges: Array<[number, number]> = [];
  for (const quote of quotes) {
    const exact = normalizeQuotes(quote.trim());
    const candidates = [exact, exact.replace(/[\s,.;:!?]+$/, "")];
    for (const needle of candidates) {
      if (needle.length < 3) continue;
      let from = haystack.indexOf(needle);
      if (from === -1) continue;
      while (from !== -1) {
        ranges.push([from, from + needle.length]);
        from = haystack.indexOf(needle, from + needle.length);
      }
      break;
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  const segments: Array<{ text: string; quoted: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) segments.push({ text: passage.slice(cursor, start), quoted: false });
    segments.push({ text: passage.slice(start, end), quoted: true });
    cursor = end;
  }
  if (cursor < passage.length) segments.push({ text: passage.slice(cursor), quoted: false });
  return segments;
}

/** Props accepted by `InlineCitation.Trigger`. */
export interface InlineCitationTriggerProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** React 19: ref is a regular prop. */
  ref?: React.Ref<HTMLButtonElement>;
}

/** Citation chip: the cited page (`p. 52`), or the citation number when there is no page. */
function InlineCitationTrigger({
  className,
  children,
  onClick,
  onMouseEnter,
  onMouseLeave,
  ref,
  ...props
}: InlineCitationTriggerProps): React.ReactElement {
  const {
    index,
    sources,
    triggerClasses,
    onCitationClick,
    cardVisible,
    show,
    hide,
    toggle,
    setTriggerRef,
  } = useInlineCitation();

  const setRef = React.useCallback((node: HTMLButtonElement | null) => {
    setTriggerRef(node);
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [ref, setTriggerRef]);

  return (
    <span className="relative inline-block">
      <button
        {...props}
        ref={setRef}
        type={props.type ?? "button"}
        aria-expanded={cardVisible}
        onClick={(event) => {
          onClick?.(event);
          if (event.defaultPrevented) return;
          // A click (or a tap on a phone, which has no hover) opens the card.
          toggle();
          onCitationClick?.(index);
        }}
        onMouseEnter={(event) => {
          show();
          onMouseEnter?.(event);
        }}
        onMouseLeave={(event) => {
          hide();
          onMouseLeave?.(event);
        }}
        className={cn(
          "inline-flex items-center justify-center",
          "h-4 min-w-4 px-1.5 rounded-full border border-[var(--outline-border)] text-[10px] font-semibold leading-none tabular-nums whitespace-nowrap",
          "bg-[var(--accent)] text-[var(--soft)]",
          "hover:border-[var(--faint)] hover:text-[var(--foreground)] transition-colors",
          "cursor-pointer align-super -translate-y-px ml-0.5",
          triggerClasses,
          className,
        )}
      >
        {children ?? formatCitationPages(sources) ?? index + 1}
      </button>
    </span>
  );
}
InlineCitationTrigger.displayName = "InlineCitation.Trigger";

/** Props accepted by `InlineCitation.Card`. */
export interface InlineCitationCardProps extends React.HTMLAttributes<HTMLDivElement> {
  /** React 19: ref is a regular prop. */
  ref?: React.Ref<HTMLDivElement>;
}

/** Positioned card: above or below the marker, or a bottom sheet on a phone. */
function InlineCitationCard({
  className,
  children,
  style,
  onMouseEnter,
  onMouseLeave,
  ref,
  ...props
}: InlineCitationCardProps): React.ReactElement | null {
  const {
    sources,
    cardVisible,
    cardStyle,
    placement,
    portalContainer,
    show,
    hide,
    setCardRef,
  } = useInlineCitation();

  const setRef = React.useCallback((node: HTMLDivElement | null) => {
    setCardRef(node);
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [ref, setCardRef]);

  if (!cardVisible || sources.length === 0) return null;

  const card = (
    <div
      {...props}
      ref={setRef}
      data-placement={placement}
      style={{ ...cardStyle, ...style }}
      className={cn(
        "group/citation animate-in fade-in duration-150",
        placement === "sheet" ? "w-full" : "w-80",
        className,
      )}
      onMouseEnter={(event) => {
        show();
        onMouseEnter?.(event);
      }}
      onMouseLeave={(event) => {
        hide();
        onMouseLeave?.(event);
      }}
    >
      {children ?? <InlineCitationCardBody />}
    </div>
  );
  return portalContainer ? createPortal(card, portalContainer) : card;
}
InlineCitationCard.displayName = "InlineCitation.Card";

function InlineCitationPager(): React.ReactElement | null {
  const { sources, active, setActive } = useInlineCitation();
  if (sources.length < 2) return null;
  const pagerButton =
    "inline-flex size-5 items-center justify-center rounded-full text-sm leading-none text-[var(--soft)] hover:bg-[var(--tertiary)] hover:text-[var(--foreground)] disabled:opacity-40 disabled:hover:bg-transparent";
  return (
    <div className="flex shrink-0 items-center gap-1 text-[11px] tabular-nums text-[var(--soft)]">
      <button
        type="button"
        aria-label="Previous passage"
        className={pagerButton}
        disabled={active === 0}
        onClick={() => setActive(active - 1)}
      >
        ‹
      </button>
      <span>{`${active + 1} of ${sources.length}`}</span>
      <button
        type="button"
        aria-label="Next passage"
        className={pagerButton}
        disabled={active === sources.length - 1}
        onClick={() => setActive(active + 1)}
      >
        ›
      </button>
    </div>
  );
}

/** Opens a scrolled passage on its first highlighted quote, a line below the top so the lead-in shows. */
function scrollToFirstQuote(node: HTMLQuoteElement | null): void {
  const mark = node?.querySelector("mark");
  if (!node || !mark) return;
  node.scrollTop = Math.max(0, mark.offsetTop - 24);
}

function InlineCitationCardBody(): React.ReactElement | null {
  const { sources, quotes, active } = useInlineCitation();
  const source = sources[active];
  if (!source) return null;
  const isDocument = source.page != null;

  return (
    <div
      className={cn(
        // A long passage scrolls inside the card: the card never runs off a short screen or fills a phone.
        "flex max-h-[min(24rem,60vh,var(--citation-card-room,100vh))] flex-col rounded-lg bg-[var(--popover)] p-3.5 text-left shadow-sm",
        "group-data-[placement=sheet]/citation:max-h-[70vh]",
        "group-data-[placement=sheet]/citation:rounded-b-none group-data-[placement=sheet]/citation:rounded-t-2xl",
        "group-data-[placement=sheet]/citation:border-t group-data-[placement=sheet]/citation:border-[var(--outline-border)]",
        "group-data-[placement=sheet]/citation:px-5 group-data-[placement=sheet]/citation:pt-4 group-data-[placement=sheet]/citation:pb-8",
        "group-data-[placement=sheet]/citation:shadow-[0_-8px_24px_rgba(0,0,0,0.08)]",
      )}
    >
      <div className="flex min-w-0 shrink-0 items-start justify-between gap-3">
        <p className="min-w-0 text-sm font-medium text-[var(--foreground)] line-clamp-2">
          {isDocument ? `${source.title} · Page ${source.page}` : source.title}
        </p>
        <InlineCitationPager />
      </div>
      {source.url && (
        <p className="text-[10px] text-[var(--faint)] truncate mt-1 flex shrink-0 items-center gap-1">
          <svg
            className="size-2.5 shrink-0"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1 2-2V8a2 2 0 0 1 2-2h6" />
            <polyline points="15 3 21 3 21 9" />
            <line x1="10" y1="14" x2="21" y2="3" />
          </svg>
          {source.url}
        </p>
      )}

      {source.snippet && (
        <blockquote
          // Remount per passage so each one opens on its first quote.
          key={active}
          ref={scrollToFirstQuote}
          className={cn(
            "relative mt-2.5 min-h-0 overflow-y-auto overscroll-contain [scrollbar-width:thin] [scrollbar-color:var(--border)_transparent] border-l-2 border-[var(--outline-border)] pl-3 text-sm leading-6 text-[var(--foreground)]",
            // A document passage is the proof of the quote: show all of it.
            !isDocument && "line-clamp-4",
          )}
        >
          {highlightQuotes(source.snippet, quotes).map((segment, i) =>
            segment.quoted
              ? (
                <mark
                  key={i}
                  className="rounded-sm bg-[var(--accent)] text-[var(--foreground)] [box-decoration-break:clone]"
                >
                  {segment.text}
                </mark>
              )
              : <React.Fragment key={i}>{segment.text}</React.Fragment>
          )}
        </blockquote>
      )}

      {source.score != null && (
        <div className="mt-2.5 flex items-center gap-2">
          <span className="text-[10px] text-[var(--faint)] shrink-0">
            Relevance
          </span>
          <div className="flex-1 h-1 rounded-full bg-[var(--edge-medium)] overflow-hidden">
            <div
              className={cn(
                "h-full rounded-full transition-all",
                source.score >= 0.7
                  ? "bg-emerald-500"
                  : source.score >= 0.4
                  ? "bg-amber-500"
                  : "bg-neutral-400",
              )}
              style={{ width: `${Math.round(source.score * 100)}%` }}
            />
          </div>
          <span className="text-[10px] tabular-nums text-[var(--faint)]">
            {Math.round(source.score * 100)}%
          </span>
        </div>
      )}
    </div>
  );
}

const NO_QUOTES: string[] = [];

/** Render inline citation. */
function InlineCitationRoot({
  index,
  source,
  sources: citedSources,
  quotes = NO_QUOTES,
  className,
  onClick,
  children,
}: InlineCitationProps): React.ReactElement {
  const sources = React.useMemo(
    () => citedSources ?? (source ? [source] : []),
    [citedSources, source],
  );
  const [cardVisible, setCardVisible] = React.useState(false);
  // A card opened by click stays open when the pointer leaves.
  const [pinned, setPinned] = React.useState(false);
  const [active, setActive] = React.useState(0);
  const timerRef = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const cardRef = React.useRef<HTMLDivElement>(null);
  const [cardStyle, setCardStyle] = React.useState<React.CSSProperties>({});
  const [placement, setPlacement] = React.useState<CardPlacement>("above");
  const [portalContainer, setPortalContainer] = React.useState<HTMLElement | null>(null);

  const positionCard = React.useCallback((card: HTMLDivElement | null) => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    // The nearest token scope keeps the card's colours; the body is the fallback.
    setPortalContainer(
      trigger.closest<HTMLElement>(UI_SCOPE_SELECTOR) ?? trigger.ownerDocument.body,
    );

    const viewportWidth = globalThis.innerWidth;
    const viewportHeight = globalThis.innerHeight;
    if (viewportWidth < SHEET_MAX_WIDTH_PX) {
      // A phone: a bottom sheet keeps the cited answer visible above it.
      setPlacement("sheet");
      setCardStyle({ position: "fixed", left: 0, right: 0, bottom: 0, zIndex: 9999 });
      return;
    }

    const triggerRect = trigger.getBoundingClientRect();
    const cardRect = card?.getBoundingClientRect();
    const measuredWidth = cardRect?.width || 320;
    const measuredHeight = cardRect?.height ?? 0;
    const centeredLeft = triggerRect.left + triggerRect.width / 2 - measuredWidth / 2;
    const left = Math.max(
      VIEWPORT_PADDING_PX,
      Math.min(centeredLeft, viewportWidth - measuredWidth - VIEWPORT_PADDING_PX),
    );
    // The room on each side of the chip. A card that fits neither side goes to the roomier one
    // and is capped to it, so its passage scrolls instead of running off the screen.
    const roomAbove = triggerRect.top - 2 * VIEWPORT_PADDING_PX;
    const roomBelow = viewportHeight - triggerRect.bottom - 2 * VIEWPORT_PADDING_PX;
    const above = measuredHeight <= roomAbove ||
      (measuredHeight > roomBelow && roomAbove >= roomBelow);
    const room = Math.max(0, above ? roomAbove : roomBelow);
    const capped = { "--citation-card-room": `${room}px` } as React.CSSProperties;
    if (above) {
      setPlacement("above");
      setCardStyle({
        ...capped,
        position: "fixed",
        left,
        bottom: viewportHeight - triggerRect.top + VIEWPORT_PADDING_PX,
        zIndex: 9999,
      });
    } else {
      setPlacement("below");
      setCardStyle({
        ...capped,
        position: "fixed",
        left,
        top: triggerRect.bottom + VIEWPORT_PADDING_PX,
        zIndex: 9999,
      });
    }
  }, []);

  const open = React.useCallback(() => {
    setActive(0);
    setCardVisible(true);
  }, []);

  const show = React.useCallback(() => {
    clearTimeout(timerRef.current);
    if (cardVisible) return;
    timerRef.current = setTimeout(() => {
      positionCard(cardRef.current);
      open();
    }, 150);
  }, [cardVisible, open, positionCard]);

  const hide = React.useCallback(() => {
    clearTimeout(timerRef.current);
    if (pinned) return;
    timerRef.current = setTimeout(() => setCardVisible(false), 100);
  }, [pinned]);

  const close = React.useCallback(() => {
    clearTimeout(timerRef.current);
    setPinned(false);
    setCardVisible(false);
  }, []);

  const toggle = React.useCallback(() => {
    if (pinned) {
      close();
      return;
    }
    clearTimeout(timerRef.current);
    positionCard(cardRef.current);
    setPinned(true);
    if (!cardVisible) open();
  }, [cardVisible, close, open, pinned, positionCard]);

  // Re-place the card once it has its height, and whenever paging changes it.
  useIsomorphicLayoutEffect(() => {
    if (cardVisible) positionCard(cardRef.current);
  }, [active, cardVisible, positionCard]);

  React.useEffect(() => {
    if (!pinned) return;
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || cardRef.current?.contains(target)) return;
      close();
    };
    // Escape goes through the shared arbiter, so inside a Dialog it closes only the card.
    const unregisterLayer = registerDismissableLayer(document, () => cardRef.current, close);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      unregisterLayer();
    };
  }, [close, pinned]);

  const setTriggerRef = React.useCallback((node: HTMLButtonElement | null) => {
    triggerRef.current = node;
  }, []);
  const setCardRef = React.useCallback((node: HTMLDivElement | null) => {
    cardRef.current = node;
  }, []);

  React.useEffect(() => () => clearTimeout(timerRef.current), []);

  const contextValue = React.useMemo<InlineCitationContextValue>(() => ({
    index,
    sources,
    quotes,
    active,
    setActive,
    triggerClasses: className,
    onCitationClick: onClick,
    cardVisible,
    cardStyle,
    placement,
    portalContainer,
    show,
    hide,
    toggle,
    setTriggerRef,
    setCardRef,
  }), [
    index,
    sources,
    quotes,
    active,
    className,
    onClick,
    cardVisible,
    cardStyle,
    placement,
    portalContainer,
    show,
    hide,
    toggle,
    setTriggerRef,
    setCardRef,
  ]);

  return (
    <InlineCitationContext.Provider value={contextValue}>
      {children ?? (
        <>
          <InlineCitationTrigger />
          <InlineCitationCard />
        </>
      )}
    </InlineCitationContext.Provider>
  );
}
InlineCitationRoot.displayName = "InlineCitation";

/** Render the default citation or compose its `Trigger` and `Card` parts. */
export const InlineCitation = Object.assign(InlineCitationRoot, {
  Trigger: InlineCitationTrigger,
  Card: InlineCitationCard,
});
