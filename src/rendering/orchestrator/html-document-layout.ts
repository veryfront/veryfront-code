import type { MDXFrontmatter } from "#veryfront/transforms/mdx/types.ts";
import {
  moveHeadMarkersIntoBody,
  readDocumentStructure,
  readTagAttributes,
} from "#veryfront/html/document-structure.ts";
import { getHostEnv } from "#veryfront/platform/compat/process.ts";
import type { ManagedHeadDescriptor } from "#veryfront/html/managed-head-protocol.ts";
import { decodeAttribute, describeAuthoredHead } from "./html-head.ts";

/** Server setting: merge a document that a layout renders into the framework's document. */
export const LAYOUT_DOCUMENTS_ENV = "VERYFRONT_LAYOUT_DOCUMENTS";

/** A layout's own `<html>`, taken apart. */
export interface LayoutDocument {
  readonly htmlTag: string;
  readonly bodyTag: string;
  readonly headContent: string;
  readonly bodyContent: string;
  readonly title: string | undefined;
  /** Tags that the browser keeps when it navigates between pages. */
  readonly head: readonly ManagedHeadDescriptor[];
}

/** Metadata that goes into the head next to the layout's own tags. */
const HEAD_METADATA = [
  "title",
  "description",
  "viewport",
  "themeColor",
  "meta",
  "links",
  "icons",
  "scripts",
  "styles",
  "og",
  "twitter",
  "metadata",
];

/**
 * Read the document that a layout rendered without a doctype. Returns nothing
 * when the setting is off, or when the content is not one complete document.
 */
export function readLayoutDocument(content: string): LayoutDocument | undefined {
  if (!/^\s*<html[\s>]/i.test(content) || getHostEnv(LAYOUT_DOCUMENTS_ENV) !== "1") {
    return undefined;
  }

  // A marker within the head would end it there.
  const html = moveHeadMarkersIntoBody(content.trim());
  const { htmlTag, headTag, headEnd, headElements, bodyTag, bodyEnd } = readDocumentStructure(html);
  if (!htmlTag || !bodyTag || bodyEnd === undefined || headEnd === undefined) return undefined;
  if (!/^<\/body\s*>\s*<\/html\s*>$/i.test(html.slice(bodyEnd))) return undefined;

  const isCharset = ({ tagName, attributes }: typeof headElements[number]) =>
    tagName === "meta" && attributes.charset !== undefined;
  const headStart = headTag?.end ?? htmlTag.end;
  let headContent = "";
  let index = headStart;
  // The framework declares the encoding itself, as the first element.
  for (const { start, end } of headElements.filter(isCharset)) {
    headContent += html.slice(index, start);
    index = end;
  }
  headContent += html.slice(index, headEnd);

  const title = headElements.find(({ tagName }) => tagName === "title");
  const titleText = title && html.slice(title.start, title.end)
    .replace(/^<title[^>]*>/i, "").replace(/<\/title[^>]*>$/i, "");
  return {
    htmlTag: html.slice(htmlTag.start, htmlTag.end),
    bodyTag: html.slice(bodyTag.start, bodyTag.end),
    headContent,
    bodyContent: html.slice(bodyTag.end, bodyEnd),
    title: titleText && decodeAttribute(titleText),
    head: describeAuthoredHead(headElements),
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
