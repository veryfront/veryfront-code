import * as React from "react";
import {
  type MarkdownComponents,
  type MarkdownElementRendererProps,
  useInstalledMarkdownRenderer,
} from "../../markdown.tsx";
import { ChatMarkdown } from "../../chat-markdown.tsx";
import { useMessageContextOptional } from "../contexts/message-context.tsx";
import { extractSourcesFromParts } from "../utils/message-parts.ts";
import { InlineCitation } from "../components/inline-citation.tsx";
import type { Source } from "../components/sources.tsx";

const CitationSources = React.createContext<Source[]>([]);
const TEXT_ELEMENTS = ["p", "li", "h1", "h2", "h3", "h4", "h5", "h6", "td", "th"] as const;
const LITERAL_ELEMENTS = new Set(["a", "code", "pre", "button", "img"]);

function citeText(text: string, sources: Source[]): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(/\[(\d+)\]/gu)) {
    const sourceIndex = Number(match[1]) - 1;
    const source = sources[sourceIndex];
    if (!source) continue;
    nodes.push(text.slice(cursor, match.index));
    nodes.push(<InlineCitation key={match.index} index={sourceIndex} source={source} />);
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

function citationComponents(components?: MarkdownComponents): MarkdownComponents {
  const result = { ...components };
  for (const tag of TEXT_ELEMENTS) {
    const Element = components?.[tag] ?? tag;
    result[tag] = function CitationElement({ children, ...props }: MarkdownElementRendererProps) {
      const sources = React.useContext(CitationSources);
      // HAST metadata belongs to the parser, not a native DOM element.
      if (typeof Element === "string") delete props.node;
      return <Element {...props}>{citeChildren(children, sources)}</Element>;
    };
  }
  return result;
}

/** Attach the current message's sources to semantic answer text in either layout. */
export function MessageCitationMarkdown(props: React.ComponentProps<typeof ChatMarkdown>) {
  const context = useMessageContextOptional();
  const renderer = useInstalledMarkdownRenderer();
  const sources = React.useMemo(
    () => context ? extractSourcesFromParts(context.message.parts) : [],
    [context?.message.parts],
  );
  const components = React.useMemo(() => citationComponents(props.components), [props.components]);
  if (!renderer || sources.length === 0) return <ChatMarkdown {...props} />;
  return (
    <CitationSources.Provider value={sources}>
      <ChatMarkdown {...props} components={components} />
    </CitationSources.Provider>
  );
}
