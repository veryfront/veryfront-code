import type { MDXFrontmatter } from "#veryfront/transforms/mdx/types.ts";
import {
  moveHeadMarkersIntoBody,
  readDocumentStructure,
  readTagAttributes,
} from "#veryfront/html/document-structure.ts";
import { buildNonceAttribute } from "#veryfront/html/html-escape.ts";
import { CLIENT_PAGE_ISLAND_ID } from "#veryfront/rendering/rsc/page-island.ts";
import { jsonForInlineScript } from "#veryfront/security/client/html-sanitizer.ts";
import { isLayoutDocumentsEnabled } from "../layout-documents-setting.ts";
import {
  HEAD_SHELL_PROVENANCE_ATTRIBUTE,
  type ManagedHeadAttribute,
  type ManagedHeadDescriptor,
} from "#veryfront/html/managed-head-protocol.ts";
import { decodeAttribute, describeAuthoredHead, headElementKeys } from "./html-head.ts";

export { LAYOUT_DOCUMENTS_ENV } from "../layout-documents-setting.ts";

/** A layout's own `<html>`, taken apart. */
export interface LayoutDocument {
  readonly htmlTag: string;
  readonly bodyTag: string;
  readonly headContent: string;
  /** The same with every copy of a repeated tag, which React takes over one by one. */
  readonly browserHeadContent: string;
  readonly bodyContent: string;
  readonly title: string | undefined;
  /** The root layout is part of the page that starts in the browser. */
  readonly isIsland: boolean;
  /** Tags that the browser keeps when it navigates between pages. */
  readonly head: readonly ManagedHeadDescriptor[];
  /** An outer layout's tags that an inner layout's tag with the same key replaced. */
  readonly replacedHead: readonly ManagedHeadDescriptor[];
}

/**
 * Metadata that goes into the head next to the layout's own tags. Scripts are
 * not part of it, because they run after the content.
 */
const HEAD_METADATA = [
  "title",
  "description",
  "viewport",
  "themeColor",
  "meta",
  "links",
  "icons",
  "styles",
  "og",
  "twitter",
  "metadata",
];

const ISLAND = `<div id="${CLIENT_PAGE_ISLAND_ID}">`;

/**
 * Take a document out of the island of a root layout that runs in the browser.
 * React writes the tags that belong in the head before such an island.
 */
function readIslandDocument(content: string): { html: string; islandTag: string } {
  const start = content.indexOf(`${ISLAND}<html`);
  if (start < 0 || !content.endsWith("</div>")) return { html: content, islandTag: "" };

  const document = content.slice(start + ISLAND.length, -"</div>".length);
  const { htmlTag, headTag } = readDocumentStructure(document);
  const headStart = headTag?.end ?? htmlTag?.end ?? 0;
  return {
    html: document.slice(0, headStart) + content.slice(0, start) + document.slice(headStart),
    islandTag: ISLAND,
  };
}

/**
 * Read the document that a layout rendered. Returns nothing
 * when the setting is off, or when the content is not one complete document.
 */
export function readLayoutDocument(content: string): LayoutDocument | undefined {
  if (!isLayoutDocumentsEnabled()) return undefined;
  const { html: document, islandTag } = readIslandDocument(
    content.trim().replace(/^<!doctype html>\s*/i, ""),
  );
  if (!/^<html[\s>]/i.test(document)) return undefined;

  // A marker within the head would end it there.
  const html = moveHeadMarkersIntoBody(document);
  const { htmlTag, headTag, headEnd, headElements, bodyTag, bodyEnd } = readDocumentStructure(html);
  if (!htmlTag || !bodyTag || bodyEnd === undefined || headEnd === undefined) return undefined;
  if (!/^<\/body\s*>\s*<\/html\s*>$/i.test(html.slice(bodyEnd))) return undefined;

  const isCharset = ({ tagName, attributes }: typeof headElements[number]) =>
    tagName === "meta" && attributes.charset !== undefined;
  const headStart = headTag?.end ?? htmlTag.end;
  const headContentWithout = (removed: typeof headElements) => {
    let content = "";
    let index = headStart;
    for (const { start, end } of removed) {
      content += html.slice(index, start);
      index = end;
    }
    return content + html.slice(index, headEnd);
  };
  // An inner layout replaces the tags of an outer one that a page has only once.
  const isReplaced = (element: typeof headElements[number], position: number) =>
    element.tagName !== "script" &&
    headElementKeys(element).some((key) =>
      headElements.slice(position + 1).some((later) => headElementKeys(later).includes(key))
    );
  const kept = headElements.filter((element, position) =>
    !isCharset(element) && !isReplaced(element, position)
  );
  // Unlike titles, these have no copy that React takes over in the browser.
  const replacedSingletons = headElements.filter((element, position) =>
    (element.tagName === "meta" || element.tagName === "link") && !isCharset(element) &&
    isReplaced(element, position)
  );

  const title = kept.find(({ tagName }) => tagName === "title");
  const titleTag = title ? html.slice(title.start, title.end) : "";
  const titleText = titleTag
    .replace(/^<title(?:[^>"']|"[^"]*"|'[^']*')*>/i, "").replace(/<\/title[^>]*>$/i, "");
  return {
    htmlTag: html.slice(htmlTag.start, htmlTag.end),
    bodyTag: html.slice(bodyTag.start, bodyTag.end),
    // The framework declares the encoding itself, as the first element.
    headContent: headContentWithout(headElements.filter((element) => !kept.includes(element))),
    // A browser shows the first title.
    browserHeadContent: titleTag +
      headContentWithout(
        headElements.filter((element) =>
          isCharset(element) || element === title || replacedSingletons.includes(element)
        ),
      ),
    bodyContent: islandTag + html.slice(bodyTag.end, bodyEnd) + (islandTag && "</div>"),
    title: title && decodeAttribute(titleText),
    isIsland: islandTag !== "",
    head: describeAuthoredHead(kept),
    replacedHead: describeAuthoredHead(replacedSingletons),
  };
}

/** The metadata without what belongs in the head, which the caller adds afterwards. */
export function withoutHeadMetadata(frontmatter: MDXFrontmatter): MDXFrontmatter {
  const nested = frontmatter.metadata;
  const merged = {
    ...frontmatter,
    ...(nested && typeof nested === "object" ? nested : {}),
  } as MDXFrontmatter;
  return Object.fromEntries(
    Object.entries(merged).filter(([name]) => !HEAD_METADATA.includes(name)),
  ) as MDXFrontmatter;
}

/** The layout's tag with the attributes of the framework's tag that it does not have. */
function mergeTag(name: "html" | "body", authored: string, framework: string): string {
  const attributes = readTagAttributes(authored);
  for (const [key, value] of readTagAttributes(framework)) {
    const own = attributes.get(key);
    if (own === undefined) attributes.set(key, value);
    else if (key === "class") attributes.set(key, `${own} ${value}`.trim());
  }
  const markup = [...attributes].map(([key, value]) =>
    value === "" ? key : `${key}="${value.replaceAll('"', "&quot;")}"`
  );
  return `<${[name, ...markup].join(" ")}>`;
}

/** Put the layout's `<html>`, `<head>` and `<body>` into the framework's document. */
export function mergeLayoutDocument(
  shell: { readonly start: string; readonly end: string },
  layout: LayoutDocument,
): { start: string; end: string } {
  const { start, end } = shell;
  const { htmlTag, headEnd, headElements, bodyTag } = readDocumentStructure(start);
  if (!htmlTag || !bodyTag || headEnd === undefined) {
    throw new Error("Generated HTML shell is incomplete");
  }

  let head = "";
  let index = htmlTag.end;
  // What is left of the page's metadata here are defaults. The real values are
  // added next to the layout's tags, so that each appears once.
  for (const element of headElements) {
    const isMetadata = element.tagName === "title" ||
      (element.tagName === "meta" && element.attributes.charset === undefined);
    if (!isMetadata) continue;
    head += start.slice(index, element.start);
    index = element.end;
  }
  head += start.slice(index, headEnd);

  return {
    start: start.slice(0, htmlTag.start) +
      mergeTag("html", layout.htmlTag, start.slice(htmlTag.start, htmlTag.end)) +
      head + layout.headContent + "\n" + start.slice(headEnd, bodyTag.start) +
      mergeTag("body", layout.bodyTag, start.slice(bodyTag.start, bodyTag.end)) +
      start.slice(bodyTag.end),
    end,
  };
}

/** A layout's head tag that the page's metadata or `Head` replaced on the server. */
export interface OverriddenLayoutTag {
  readonly tagName: string;
  /** The layout's own attributes, which React adds again in the browser. */
  readonly layout: readonly ManagedHeadAttribute[];
  /** The attributes that won on the server. */
  readonly winner: readonly ManagedHeadAttribute[];
  /**
   * An inner layout's tag won, which React adds itself, so React's copy of
   * this one is left without attributes instead.
   */
  readonly replacedByLayout?: true;
}

/** Attributes that only the server adds, which the browser script ignores too. */
const SERVER_ONLY_ATTRIBUTES = new Set([HEAD_SHELL_PROVENANCE_ATTRIBUTE, "nonce", "itemprop"]);

function comparableAttributes(
  descriptor: ManagedHeadDescriptor,
): readonly ManagedHeadAttribute[] {
  return descriptor.attributes.filter(([name]) => !SERVER_ONLY_ATTRIBUTES.has(name));
}

/**
 * The layout's singleton tags (description, viewport, canonical and the like)
 * whose value lost to the page in the finished `document`.
 */
export function findOverriddenLayoutTags(
  layout: LayoutDocument,
  document: string,
): OverriddenLayoutTag[] {
  const final = describeAuthoredHead(readDocumentStructure(document).headElements);
  const overridden: OverriddenLayoutTag[] = [];
  for (const own of layout.head) {
    if (final.some(({ signature }) => signature === own.signature)) continue;
    const winner = final.find(({ singletonKey }) => singletonKey === own.singletonKey);
    if (winner === undefined) continue;
    overridden.push({
      tagName: own.tagName,
      layout: comparableAttributes(own),
      winner: comparableAttributes(winner),
    });
  }
  for (const own of layout.replacedHead) {
    // An identical inner tag is one copy that React's cleanup already handles.
    if (layout.head.some(({ signature }) => signature === own.signature)) continue;
    const winner = final.find(({ singletonKey }) => singletonKey === own.singletonKey);
    if (winner === undefined) continue;
    overridden.push({
      tagName: own.tagName,
      layout: comparableAttributes(own),
      winner: comparableAttributes(winner),
      replacedByLayout: true,
    });
  }
  return overridden;
}

/**
 * A layout that also runs in the browser adds its head tags again there. This
 * removes the server's copy of each while React starts the page, and keeps the
 * page's title before the layout's. React would write the layout's title into
 * the first title it finds, except into one with an itemprop attribute, so the
 * page's title has one until React has rendered the layout's. A tag that React
 * uses always stays. When React adds a layout tag whose value the
 * page replaced, React's tag takes the page's value and the server's copy
 * goes, so the page's value still wins and appears once. When an inner
 * layout's tag replaced it, React adds that one too, so React's copy of the
 * outer tag loses its attributes and has no effect. So does a layout tag that
 * React adds when it already uses a tag with the page's value. The script has
 * to be the last element of the head.
 */
export function buildLayoutHeadScript(
  layout: LayoutDocument,
  nonce: string | undefined,
  overridden: readonly OverriddenLayoutTag[] = [],
): string {
  return `<script${buildNonceAttribute(nonce)}>
(function(){
  var head=document.head,own=[].slice.call(head.children),title=head.querySelector("title"),layoutTitle=${
    jsonForInlineScript(layout.title ?? null)
  },overridden=${jsonForInlineScript(overridden)};
  function plain(e){var c=e.cloneNode(true);c.removeAttribute("${HEAD_SHELL_PROVENANCE_ATTRIBUTE}");c.removeAttribute("nonce");c.removeAttribute("itemprop");return c}
  function usedByReact(e){return Object.keys(e).some(function(key){return key.indexOf("__react")===0})}
  function make(tag,attributes){var e=document.createElement(tag);attributes.forEach(function(a){e.setAttribute(a[0],a[1])});return e}
  function clear(node){[].slice.call(node.attributes).forEach(function(a){node.removeAttribute(a.name)})}
  function takeWinner(node){
    var o=overridden.filter(function(o){return node.tagName.toLowerCase()===o.tagName&&plain(node).isEqualNode(make(o.tagName,o.layout))})[0];
    if(!o)return;
    if(o.replacedByLayout)return clear(node);
    var winner=make(o.tagName,o.winner),copies=[].filter.call(head.children,function(e){return e!==node&&plain(e).isEqualNode(winner)});
    if(copies.some(usedByReact))return clear(node);
    var server=copies.filter(function(e){return own.indexOf(e)>=0})[0];
    if(!server)return;
    clear(node);
    o.winner.forEach(function(a){node.setAttribute(a[0],a[1])});
    server.remove();own=own.filter(function(e){return e!==server});
  }
  function added(node){
    if(!/^(TITLE|META|LINK|STYLE)$/.test(node.tagName)||node.rel==="stylesheet"||own.indexOf(node)>=0)return;
    if(usedByReact(node))takeWinner(node);
    own=own.filter(function(e){if(usedByReact(e)||e.tagName!==node.tagName||!plain(e).isEqualNode(plain(node)))return true;e.remove();return false});
    if(node.tagName==="TITLE"&&node.text===layoutTitle&&title&&title.parentNode===head)head.insertBefore(title,head.querySelector("title"));
  }
  function isStart(node){return usedByReact(node)&&!/^(stylesheet|preload|modulepreload|preconnect|dns-prefetch)$/.test(node.rel)}
  if(title&&layoutTitle!==null)title.setAttribute("itemprop","");
  new MutationObserver(function(records,observer){
    var started=false;
    records.forEach(function(r){r.addedNodes.forEach(function(node){started=isStart(node)||started;added(node)})});
    if(!started&&!own.some(usedByReact))return;
    if(layoutTitle!==null&&![].some.call(head.querySelectorAll("title"),function(e){return usedByReact(e)&&e.text===layoutTitle}))return;
    if(title)title.removeAttribute("itemprop");
    observer.disconnect();
  }).observe(head,{childList:true});
})();
</script>`;
}
