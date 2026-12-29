import * as React from "react";
import {
  type MarkdownComponents,
  type MarkdownElementRendererProps,
  useInstalledMarkdownRenderer,
} from "../../markdown.tsx";
import { ChatMarkdown } from "../../chat-markdown.tsx";
import { useMessageContextOptional } from "../contexts/message-context.tsx";
import { extractNativeSources } from "../utils/message-parts.ts";
import { InlineCitation } from "../components/inline-citation.tsx";
import type { Source } from "../components/sources.tsx";

const CitationContext = React.createContext<{
  sources: Source[];
  components?: MarkdownComponents;
}>({ sources: [] });
const TEXT_ELEMENTS = ["p", "li", "h1", "h2", "h3", "h4", "h5", "h6", "td", "th"] as const;
const LITERAL_ELEMENTS = new Set(["a", "code", "pre", "button", "img"]);

function citeText(text: string, sources: Source[]): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/\[(\d+(?:,\s*\d+)*)\]/gu)) {
    const indices = match[1]!.split(",").map((number) => Number(number) - 1);
    const cited = indices.map((index) => sources[index]);
    // During streaming the group may still be incomplete. Never attribute a
    // sentence to just a subset of its references.
    if (!cited.every((source) => source !== undefined)) continue;
    nodes.push(text.slice(cursor, match.index));
    nodes.push(<InlineCitation key={match.index} index={indices[0]!} sources={cited} />);
    cursor = match.index + match[0].length;
  }
  if (cursor === 0) return text;
  nodes.push(text.slice(cursor));
  return nodes;
}

/** Keep markup intact; markers in links and code are literal content. */
function citeChildren(children: React.ReactNode, sources: Source[]): React.ReactNode {
  return React.Children.map(children, (child) => {
    if (typeof child === "string") return citeText(child, sources);
    if (!React.isValidElement<MarkdownElementRendererProps>(child)) return child;
    // Parser adapters may replace a host tag with a custom component, retaining
    // its original HAST node. Do not recurse into either form of literal content.
    const node = child.props.node as { tagName?: string } | undefined;
    const tag = typeof child.type === "string" ? child.type : node?.tagName;
    if (child.type === InlineCitation || (tag && LITERAL_ELEMENTS.has(tag))) return child;
    if (child.props.children === undefined) return child;
    return React.cloneElement(child, {}, citeChildren(child.props.children, sources));
  });
}

// Keep the component types stable even when the caller recreates its
// override map. Remounting the paragraph would close an open passage.
function citationElement(tag: typeof TEXT_ELEMENTS[number]) {
  return function CitationElement({ children, ...props }: MarkdownElementRendererProps) {
    const { sources, components } = React.useContext(CitationContext);
    const Element = components?.[tag] ?? tag;
    // HAST metadata belongs to the parser, not a native DOM element.
    if (typeof Element === "string") delete props.node;
    return <Element {...props}>{citeChildren(children, sources)}</Element>;
  };
}

const citationElements = Object.fromEntries(
  TEXT_ELEMENTS.map((tag) => [tag, citationElement(tag)]),
);

/** Attach the current message's sources to semantic answer text in either layout. */
export function MessageCitationMarkdown(props: React.ComponentProps<typeof ChatMarkdown>) {
  const context = useMessageContextOptional();
  const installed = useInstalledMarkdownRenderer();
  const renderer = props.renderer === undefined ? installed : props.renderer;
  const sources = React.useMemo(
    () => context ? extractNativeSources(context.message.parts) : [],
    [context?.message.parts],
  );
  const components = React.useMemo(() => ({ ...props.components, ...citationElements }), [
    props.components,
  ]);
  const contextValue = React.useMemo(
    () => ({ sources, components: props.components }),
    [sources, props.components],
  );
  if (!renderer || sources.length === 0) return <ChatMarkdown {...props} />;
  return (
    <CitationContext.Provider value={contextValue}>
      <ChatMarkdown {...props} components={components} />
    </CitationContext.Provider>
  );
}
