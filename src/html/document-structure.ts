import { findAttribute } from "./nonce-injection.ts";

/** An element that the author placed in the document's head. */
export interface DocumentHeadElement {
  readonly tagName: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly start: number;
  readonly end: number;
}

/** Positions in a full HTML document, as a browser reads them. */
export interface DocumentStructure {
  /** Whether the document has its own head element. */
  readonly hasHead: boolean;
  /** Where the head ends, and more head elements can go. */
  readonly headEnd: number | undefined;
  /** Where the content of the body starts. */
  readonly bodyStart: number | undefined;
  /** Where the content of the body ends. */
  readonly bodyEnd: number | undefined;
  readonly headElements: readonly DocumentHeadElement[];
}

const HEAD_ELEMENTS = new Set([
  "base",
  "link",
  "meta",
  "noframes",
  "noscript",
  "script",
  "style",
  "template",
  "title",
]);
const TEXT_ELEMENTS = new Set([
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
]);
/** End tags that start an empty body when none was opened. */
const BODY_END_TAGS = new Set(["body", "br", "html"]);
const TAG_NAME = /<(\/?)([a-z][^\s/>]*)/iy;
/** Text other than the whitespace that a browser ignores before the body. */
const VISIBLE_TEXT = /[^\t\n\f\r \ufeff]/;
const IDENTITY_ATTRIBUTES = ["name", "property", "media", "rel", "charset"];

/** Start of the next tag or comment, or the end of the document. A lone `<` is text. */
function findMarkup(html: string, from: number): number {
  const start = html.slice(from).search(/<[a-z/!?]/i);
  return start < 0 ? html.length : from + start;
}

/** Index of the first character from `from` that matches, or the end of the document. */
function skipTo(html: string, from: number, character: RegExp): number {
  let index = from;
  while (index < html.length && !character.test(html[index]!)) index++;
  return index;
}

/** End of the tag whose name ends at `from`, or -1. Only attribute values can be quoted. */
function findTagEnd(html: string, from: number): number {
  let index = from;
  while (index < html.length) {
    index = skipTo(html, index, /[^\s/]/);
    if (html[index] === ">") return index + 1;
    index = skipTo(html, skipTo(html, index + 1, /[\s/>=]/), /\S/);
    if (html[index] !== "=") continue;
    index = skipTo(html, index + 1, /\S/);
    const quote = html[index];
    if (quote === '"' || quote === "'") {
      const close = html.indexOf(quote, index + 1);
      if (close < 0) return -1;
      index = close + 1;
    } else {
      index = skipTo(html, index, /[\s>]/);
    }
  }
  return -1;
}

/** End of a comment that starts at `start`, or -1 if it never ends. */
function findCommentEnd(html: string, start: number): number {
  const close = /--!?>/g;
  // `<!-->` and `<!--->` are complete comments, `<!--!>` is not.
  close.lastIndex = start + 2;
  for (let match = close.exec(html); match; match = close.exec(html)) {
    if (match[0] === "-->" || match.index >= start + 4) return close.lastIndex;
    close.lastIndex = match.index + 1;
  }
  return -1;
}

/** Start of the end tag that closes the script whose text starts at `from`. */
function findScriptClose(html: string, from: number): number {
  const token = /<!--|-->|<(\/?)script(?=[\s/>])/gi;
  token.lastIndex = from;
  let state: "text" | "comment" | "nested" = "text";
  for (let match = token.exec(html); match; match = token.exec(html)) {
    if (match[0] === "-->") {
      state = "text";
    } else if (match[0] === "<!--") {
      if (state === "text") state = "comment";
      token.lastIndex = match.index + 2;
    } else if (match[1]) {
      if (state !== "nested") return match.index;
      state = "comment";
    } else if (state === "comment") {
      state = "nested";
    }
  }
  return -1;
}

/** Start of the end tag that closes the text element whose text starts at `from`. */
function findTextElementClose(html: string, tagName: string, from: number): number {
  if (tagName === "script") return findScriptClose(html, from);
  const close = new RegExp(`</${tagName}(?=[\\s/>])`, "gi");
  close.lastIndex = from;
  return close.exec(html)?.index ?? -1;
}

function readIdentityAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const name of IDENTITY_ATTRIBUTES) {
    const attribute = findAttribute(tag, name);
    if (attribute) attributes[name] = attribute.value ?? "";
  }
  return attributes;
}

function findBodyEnd(html: string, from: number): number | undefined {
  // The document's own end tag is its last one. Scripts can contain earlier ones.
  let end: number | undefined;
  for (const match of html.matchAll(/<\/body(?=[\s/>])/gi)) {
    if (match.index >= from) end = match.index;
  }
  return end;
}

/**
 * Find where the head and body of a full HTML document start and end. Text in
 * scripts, styles, comments and attributes that looks like a tag is skipped. An
 * element that does not belong in the head ends it, as it does in a browser.
 */
export function readDocumentStructure(html: string): DocumentStructure {
  const headElements: DocumentHeadElement[] = [];
  let hasHead = false;
  let headEnd: number | undefined;
  let bodyStart: number | undefined;
  let templates = 0;
  let index = 0;

  while (index < html.length) {
    const start = findMarkup(html, index);
    const text = html.slice(index, start);
    const textStart = templates === 0 ? text.search(VISIBLE_TEXT) : -1;
    if (textStart >= 0) {
      const position = index + textStart;
      headEnd ??= position;
      bodyStart = position;
      break;
    }
    if (start === html.length) break;

    if (html.startsWith("<!--", start)) {
      index = findCommentEnd(html, start);
      if (index < 0) break;
      continue;
    }

    TAG_NAME.lastIndex = start;
    const name = TAG_NAME.exec(html);
    index = name ? findTagEnd(html, TAG_NAME.lastIndex) : html.indexOf(">", start) + 1;
    if (index <= 0) break;
    if (!name) continue;

    const tagName = name[2]!.toLowerCase();
    if (name[1]) {
      if (tagName === "template") templates = Math.max(0, templates - 1);
      if (tagName === "head" && templates === 0) {
        hasHead = true;
        headEnd ??= start;
      }
      if (BODY_END_TAGS.has(tagName) && templates === 0) {
        headEnd ??= start;
        bodyStart = start;
        break;
      }
      continue;
    }

    if (templates === 0) {
      if (tagName === "html") continue;
      if (tagName === "head") {
        hasHead = true;
        continue;
      }
      if (tagName === "body" || !HEAD_ELEMENTS.has(tagName)) {
        headEnd ??= start;
        bodyStart = tagName === "body" ? index : start;
        break;
      }
    }

    if (tagName === "template") {
      templates++;
      continue;
    }

    const openingTag = html.slice(start, index);
    if (TEXT_ELEMENTS.has(tagName)) {
      const close = findTextElementClose(html, tagName, index);
      const closeEnd = close < 0 ? -1 : html.indexOf(">", close);
      if (closeEnd < 0) break;
      index = closeEnd + 1;
    }
    if (templates === 0 && headEnd === undefined) {
      headElements.push({
        tagName,
        attributes: readIdentityAttributes(openingTag),
        start,
        end: index,
      });
    }
  }

  return {
    hasHead,
    headEnd,
    bodyStart,
    bodyEnd: bodyStart === undefined ? undefined : findBodyEnd(html, bodyStart),
    headElements,
  };
}

/** Add markup at the end of the document's own head. */
export function insertAtHeadEnd(html: string, markup: string): string {
  const { hasHead, headEnd } = readDocumentStructure(html);
  if (!hasHead || headEnd === undefined) return html;
  return `${html.slice(0, headEnd)}${markup}\n${html.slice(headEnd)}`;
}
