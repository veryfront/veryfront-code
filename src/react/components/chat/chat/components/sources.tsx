import * as React from "react";
import { cn } from "../../theme.ts";
import { createStrictContext } from "../../../create-strict-context.ts";
import { CitationButton, InlineCitation } from "./inline-citation.tsx";
import { snippetText } from "./snippet-text.ts";

/** Public API contract for source. */
export interface Source {
  /** Display title shown in the pill (truncated when long). */
  title: string;
  /** Link to the source; consumers wire it up via `onSourceClick`. */
  url?: string;
  /** Relevance score (0-1); colors the pill's trailing dot. */
  score?: number;
  /** Short excerpt shown in the citation card or hover preview. */
  snippet?: string;
  /** Page of a document source, shown after its title (`report.pdf · p. 4`). */
  page?: number;
}

// ---------------------------------------------------------------------------
// Sources — compound, render-or-compose (mirrors `ToolCall` / `Reasoning`).
//
// `<Sources sources={…} />` renders the default anatomy: a flex-wrap row of
// `Sources.Pill`s. Pass children to recompose from `Sources.List` + a mapped
// set of `Sources.Pill`s, each reading `useSources()`. Every part takes
// `className`.
// ---------------------------------------------------------------------------

/** Per-list state shared with `Sources.*` sub-parts. */
export interface SourcesContextValue {
  /** The sources rendered as pills in the row. */
  sources: Source[];
  /** Click handler, invoked with the source and its index. */
  onSourceClick?: (source: Source, index: number) => void;
}

const [SourcesContext, useSourcesContext] = createStrictContext<SourcesContextValue>(
  "useSources",
  "a Sources",
);

/**
 * Read the state provided by `Sources.Root` (sources + click handler). Use it to
 * build a custom row part; throws when called outside a `Sources`.
 *
 * @example
 * ```tsx
 * function SourceCount() {
 *   const { sources } = useSources();
 *   return <span>{sources.length} sources</span>;
 * }
 * // <Sources.Root sources={sources}><SourceCount /></Sources.Root>
 * ```
 */
export const useSources = useSourcesContext;

/**
 * Read the enclosing `Sources` state if present, or `null` outside one. Lets a
 * leaf like `Sources.Pill` opt into the row's `onSourceClick` without failing
 * when rendered standalone.
 *
 * @example
 * ```tsx
 * function OptionalSourceCount() {
 *   const ctx = useSourcesOptional();
 *   if (!ctx) return null; // rendered outside a <Sources>
 *   return <span>{ctx.sources.length} sources</span>;
 * }
 * ```
 */
export function useSourcesOptional(): SourcesContextValue | null {
  return React.useContext(SourcesContext);
}

/** Props accepted by `Sources` / `Sources.Root`. */
export interface SourcesProps {
  /** The sources to render as pills. Renders nothing when empty. */
  sources: Source[];
  className?: string;
  /** Click handler, invoked with the clicked source and its index. */
  onSourceClick?: (source: Source, index: number) => void;
  /** Render each source yourself instead of using `Sources.Pill`. */
  renderItem?: (options: { item: Source; index: number }) => React.ReactNode;
  /** Compose your own row; when omitted, the default anatomy is rendered. */
  children?: React.ReactNode;
  /** React 19: `ref` is a regular prop, forwarded to the row wrapper. */
  ref?: React.Ref<HTMLDivElement>;
}

/**
 * `Sources.Root` — context provider + the row wrapper. No children renders the
 * default anatomy (`List` of `Pill`s); pass children to recompose. Renders
 * nothing when the source list is empty.
 */
function SourcesRoot(
  { sources, className, onSourceClick, renderItem, children, ref }: SourcesProps,
): React.ReactElement | null {
  if (sources.length === 0) return null;

  const context: SourcesContextValue = { sources, onSourceClick };

  return (
    <SourcesContext.Provider value={context}>
      <div
        ref={ref}
        className={cn("mt-1", className)}
      >
        {children ?? <SourcesList renderItem={renderItem} />}
      </div>
    </SourcesContext.Provider>
  );
}
SourcesRoot.displayName = "Sources.Root";

/** Props for `Sources.List` — the flex-wrap row of pills. */
export interface SourcesListProps {
  className?: string;
  /** Render each source yourself instead of using `Sources.Pill`. */
  renderItem?: (options: { item: Source; index: number }) => React.ReactNode;
  /** Compose your own pills; when omitted, one `Sources.Pill` per source. */
  children?: React.ReactNode;
  /** React 19: ref is a regular prop, forwarded to the flex-wrap row. */
  ref?: React.Ref<HTMLDivElement>;
}

/** The flex-wrap row. Renders one `Sources.Pill` per source by default. */
function SourcesList(
  { className, renderItem, children, ref }: SourcesListProps,
): React.JSX.Element {
  const { sources } = useSources();
  return (
    <div ref={ref} className={cn("flex flex-wrap gap-2", className)}>
      {children ?? sources.map((source, index) =>
        renderItem
          ? (
            <React.Fragment key={`${source.title}-${index}`}>
              {renderItem({ item: source, index })}
            </React.Fragment>
          )
          : (
            <SourcePill
              key={`${source.title}-${index}`}
              source={source}
              index={index}
            />
          )
      )}
    </div>
  );
}
SourcesList.displayName = "Sources.List";

/** Props accepted by an individual source pill. */
export interface SourcePillProps {
  /** The source this pill represents. */
  source: Source;
  /** Zero-based position in the list; rendered as the pill's `index + 1` badge. */
  index: number;
  /** Override the row handler or the default citation card for paged sources. */
  onClick?: () => void;
  className?: string;
  /** React 19: ref is a regular prop, forwarded to the pill's root wrapper. */
  ref?: React.Ref<HTMLSpanElement>;
}

/** Render a single source pill with hover preview and score-color behaviour. */
export function SourcePill(
  { source, index, onClick, className, ref }: SourcePillProps,
): React.ReactElement {
  const [showPreview, setShowPreview] = React.useState(false);
  const onSourceClick = useSourcesOptional()?.onSourceClick;
  const handleClick = onClick ?? (onSourceClick ? () => onSourceClick(source, index) : undefined);

  const openCitation = !handleClick && source.page != null;
  const classes = cn(
    "inline-flex max-w-full items-center gap-1 rounded-full border border-[var(--outline-border)] py-1 pl-1 pr-2 text-xs no-underline",
    "bg-transparent text-[var(--foreground)]",
    "transition-colors hover:bg-[var(--tertiary)]",
    handleClick || openCitation ? "cursor-pointer" : "cursor-default",
    className,
  );
  const label = (
    <>
      <span className="flex size-4 shrink-0 items-center justify-center rounded-full border border-[var(--outline-border)] text-xs font-medium">
        {index + 1}
      </span>
      <span className="ml-0.5 max-w-[150px] truncate">{source.title}</span>
      {source.page != null && (
        <span className="shrink-0 text-[var(--soft)]">{`· p. ${source.page}`}</span>
      )}
      {source.score != null && (
        <span className="ml-0.5 flex shrink-0 items-center gap-1">
          <span
            className={cn(
              "size-1.5 rounded-full",
              source.score >= 0.7
                ? "bg-emerald-500"
                : source.score >= 0.4
                ? "bg-amber-500"
                : "bg-neutral-400",
            )}
          />
        </span>
      )}
    </>
  );

  if (openCitation) {
    return (
      <span ref={ref} className="relative">
        <InlineCitation index={index} source={source}>
          <CitationButton className={classes}>{label}</CitationButton>
          <InlineCitation.Card />
        </InlineCitation>
      </span>
    );
  }

  return (
    <span ref={ref} className="relative">
      <button
        type="button"
        onClick={handleClick}
        onMouseEnter={() => setShowPreview(true)}
        onMouseLeave={() => setShowPreview(false)}
        className={classes}
      >
        {label}
      </button>

      {/* Hover preview */}
      {showPreview && source.snippet && (
        <div className="absolute bottom-full left-0 mb-2 z-50 w-64 pointer-events-none animate-in fade-in duration-150">
          <div className="rounded-sm bg-[var(--popover)] px-3 py-2.5 text-left shadow-[0_8px_24px_rgba(0,0,0,0.12),0_2px_6px_rgba(0,0,0,0.08)]">
            <p className="whitespace-pre-line text-sm text-[var(--foreground)] line-clamp-3 leading-relaxed">
              {snippetText(source.snippet)}
            </p>
          </div>
        </div>
      )}
    </span>
  );
}
SourcePill.displayName = "Sources.Pill";

/**
 * Sources — render `<Sources sources={…} />` for the default row, or compose
 * `Sources.Root` + `Sources.List` + `Sources.Pill` for a custom layout.
 * Mirrors the `ToolCall` / `Reasoning` compounds: render it, or compose it.
 */
export const Sources = Object.assign(SourcesRoot, {
  Root: SourcesRoot,
  List: SourcesList,
  Pill: SourcePill,
});
