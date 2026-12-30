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
  HEAD_REACT_MANAGED_ATTRIBUTE,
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
  /** The titles of all layouts, also those that an inner layout replaced. */
  readonly titles: readonly string[];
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
  const readTitle = ({ start, end }: typeof headElements[number]) =>
    decodeAttribute(
      html.slice(start, end)
        .replace(/^<title(?:[^>"']|"[^"]*"|'[^']*')*>/i, "").replace(/<\/title[^>]*>$/i, ""),
    );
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
    title: title && readTitle(title),
    titles: headElements.filter(({ tagName }) => tagName === "title").map(readTitle),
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

/** A layout's head tag that the page or an inner layout replaced on the server. */
export interface OverriddenLayoutTag {
  readonly tagName: string;
  /** The layout's own attributes, which React adds again in the browser. */
  readonly attributes: readonly ManagedHeadAttribute[];
}

/** Attributes that only the server adds, which the browser script ignores too. */
const SERVER_ONLY_ATTRIBUTES = new Set([HEAD_SHELL_PROVENANCE_ATTRIBUTE, "nonce", "itemprop"]);

function comparableAttributes(
  descriptor: ManagedHeadDescriptor,
): readonly ManagedHeadAttribute[] {
  return descriptor.attributes.filter(([name]) => !SERVER_ONLY_ATTRIBUTES.has(name));
}

/**
 * The layouts' singleton tags (description, viewport, canonical and the like)
 * whose value lost to the page or to an inner layout in the finished `document`,
 * from the innermost layout to the outermost.
 */
export function findOverriddenLayoutTags(
  layout: LayoutDocument,
  document: string,
): OverriddenLayoutTag[] {
  const final = describeAuthoredHead(readDocumentStructure(document).headElements);
  const hasSignature = (tags: readonly ManagedHeadDescriptor[], own: ManagedHeadDescriptor) =>
    tags.some(({ signature }) => signature === own.signature);
  return [
    ...layout.head.filter((own) => !hasSignature(final, own)),
    // An identical inner tag is one copy that the browser script already handles.
    ...layout.replacedHead.filter((own) => !hasSignature(layout.head, own)).toReversed(),
  ]
    .filter((own) => final.some(({ singletonKey }) => singletonKey === own.singletonKey))
    .map((own) => ({ tagName: own.tagName, attributes: comparableAttributes(own) }));
}

/**
 * A layout that also runs in the browser adds its head tags again there. This
 * keeps the page's values and one copy of each tag:
 *
 * - While React starts the page, its copy of a tag replaces the server's.
 * - The best title is first: one that `Head` manages, then the newest that React
 *   adds for the page, then the page's from the server, then the innermost
 *   layout's. A title gets its place in this order when this script first sees it,
 *   and keeps it if its text changes. One that React adds with the text of a
 *   layout's counts as the layout's. If it takes the place of React's last title
 *   for the page, the server's no longer counts as the page's.
 * - The titles of the server have an itemprop attribute, as the ones that `Head`
 *   manages have. React would write another title into them otherwise. `Head` can
 *   take over a title in place, so the attribute that shows this is observed.
 * - Of the tags that name the same thing, such as the canonical address, one has
 *   an effect: the page's, or else the innermost layout's. In the others the
 *   attribute that names it has another value until that one goes away or names
 *   something else. Of equal tags the newest counts as the innermost. A browser can
 *   apply a viewport or referrer tag as soon as it changes, so the one that has an
 *   effect is applied again after that.
 *
 * The last two go on after the start, because a layout's tags may arrive late.
 * A tag that React uses always stays. The script ignores its own changes and tags
 * that are already gone again. It has to be the last element of the head.
 */
export function buildLayoutHeadScript(
  layout: Pick<LayoutDocument, "titles">,
  nonce: string | undefined,
  overridden: readonly OverriddenLayoutTag[] = [],
): string {
  return `<script${buildNonceAttribute(nonce)}>
(function(){
  var head=document.head,own=[].slice.call(head.children),started=false,layoutTitles=${
    jsonForInlineScript(layout.titles)
  },overridden=${jsonForInlineScript(overridden)};
  function plain(e){var c=e.cloneNode(true);c.removeAttribute("${HEAD_SHELL_PROVENANCE_ATTRIBUTE}");c.removeAttribute("nonce");c.removeAttribute("itemprop");return c}
  function usedByReact(e){return Object.keys(e).some(function(key){return key.indexOf("__react")===0})}
  function kind(e){
    var property=e.getAttribute("property"),name=e.tagName==="LINK"?e.rel:property===null?e.getAttribute("name"):property;
    name=(name||"").trim().toLowerCase();
    return [e.tagName,name,name==="theme-color"?(e.getAttribute("media")||"").trim():""].join();
  }
  function hasOther(name,nodes){return [].some.call(head.children,function(e){return nodes.indexOf(e)<0&&kind(e)===name})}
  var replaceable=[];
  function trackReplaceable(node){
    var place=overridden.findIndex(function(o){
      var e=document.createElement(o.tagName);
      o.attributes.forEach(function(a){e.setAttribute(a[0],a[1])});
      return plain(node).isEqualNode(e);
    });
    if(place<0)return false;
    replaceable.unshift({node:node,place:place,names:{}});
    return hasOther(kind(node),[node]);
  }
  var OFF="vf-replaced",NAMES=["rel","name","property"];
  function isOff(t){return Object.keys(t.names).length>0}
  function setNames(node,names){NAMES.forEach(function(n){if(node.getAttribute(n)===OFF)node.setAttribute(n,names[n])})}
  function restore(t){setNames(t.node,t.names);t.names={}}
  function turnOff(t){
    NAMES.forEach(function(n){
      var value=t.node.getAttribute(n);
      if(value){t.names[n]=value;t.node.setAttribute(n,OFF)}
    });
    if(!isOff(t))return;
    [].forEach.call(head.children,function(e){if(e.tagName==="META"&&kind(e)===t.kind)e.setAttribute("content",e.getAttribute("content")||"")});
  }
  function chooseReplaceable(){
    replaceable=replaceable.filter(function(t){return t.node.parentNode===head}).sort(function(a,b){return a.place-b.place});
    replaceable.forEach(function(t){
      if(isOff(t)&&NAMES.some(function(n){var value=t.node.getAttribute(n);return n in t.names?value!==OFF:value}))restore(t);
      var named=t.node.cloneNode(false);
      setNames(named,t.names);
      t.kind=kind(named);
    });
    var nodes=replaceable.map(function(t){return t.node});
    var lost=replaceable.filter(function(t,index){
      return hasOther(t.kind,nodes)||replaceable.slice(0,index).some(function(o){return o.kind===t.kind});
    });
    replaceable.forEach(function(t){if(isOff(t)&&lost.indexOf(t)<0)restore(t)});
    lost.forEach(function(t){if(!isOff(t))turnOff(t)});
  }
  var SERVER=layoutTitles.length,PAGE=SERVER+1,titles=[];
  function track(node,rank,place){titles.push({node:node,rank:rank,place:place})}
  function hasPageTitle(){return titles.some(function(t){return t.rank===PAGE})}
  function showBestTitle(){
    var best=titles.reduce(function(a,b){return b.rank>=a.rank?b:a},{rank:-1}).node;
    var first=head.querySelector("title"),top=head.querySelector("title[${HEAD_REACT_MANAGED_ATTRIBUTE}]")||best;
    if(top&&top.parentNode===head&&top!==first)head.insertBefore(top,first);
  }
  function added(node){
    if(node.parentNode!==head||!/^(TITLE|META|LINK|STYLE)$/.test(node.tagName)||node.rel==="stylesheet"||!usedByReact(node))return;
    if(titles.concat(replaceable).some(function(t){return t.node===node}))return;
    if(trackReplaceable(node))return;
    var place=node.tagName==="TITLE"?layoutTitles.lastIndexOf(node.text):-1,isLayoutTitle=place>=0,replaced=null;
    if(!started||isLayoutTitle)own=own.filter(function(e){
      if(usedByReact(e)||!plain(e).isEqualNode(plain(node)))return true;
      e.remove();
      titles.forEach(function(t){if(t.node===e)replaced=t});
      return false;
    });
    if(node.tagName==="TITLE")track(node,!isLayoutTitle?PAGE:replaced?replaced.rank:place,place);
    return isLayoutTitle;
  }
  function isStart(node){return usedByReact(node)&&!/^(stylesheet|preload|modulepreload|preconnect|dns-prefetch)$/.test(node.rel)}
  head.querySelectorAll("title").forEach(function(t,index){
    var place=layoutTitles.lastIndexOf(t.text);
    t.setAttribute("itemprop","");
    if(index===0&&place!==SERVER-1)track(t,SERVER,place);
    else if(place>=0)track(t,place,place);
  });
  function update(records){
    var starts=false,hadPageTitle=hasPageTitle(),hasNewLayoutTitle=false;
    records.forEach(function(r){r.addedNodes.forEach(function(node){
      starts=isStart(node)||starts;
      hasNewLayoutTitle=added(node)||hasNewLayoutTitle;
    })});
    titles=titles.filter(function(t){return t.node.parentNode===head});
    if(hadPageTitle&&hasNewLayoutTitle&&!hasPageTitle())titles.forEach(function(t){if(t.rank===SERVER)t.rank=t.place});
    chooseReplaceable();
    showBestTitle();
    started=started||starts;
    observer.takeRecords();
    changes.takeRecords();
  }
  var observer=new MutationObserver(update);
  var changes=new MutationObserver(function(){update(observer.takeRecords())});
  observer.observe(head,{childList:true});
  changes.observe(head,{subtree:true,attributes:true,attributeFilter:["${HEAD_REACT_MANAGED_ATTRIBUTE}","rel","name","property","media"]});
})();
</script>`;
}
