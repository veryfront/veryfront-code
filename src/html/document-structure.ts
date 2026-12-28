/** An element that the author placed in the document's head. */
export interface DocumentHeadElement {
  readonly tagName: string;
  /** As written, without decoding their values. */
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
const MARKUP = /<[a-z/!?]/gi;
const TAG_NAME = /<(\/?)([a-z][^\t\n\f\r />]*)/iy;
// HTML knows fewer whitespace characters than `\s`.
const NOT_SPACE = /[^\t\n\f\r ]/;
const NOT_SPACE_OR_SLASH = /[^\t\n\f\r /]/;
const ATTRIBUTE_NAME_END = /[\t\n\f\r />=]/;
const ATTRIBUTE_VALUE_END = /[\t\n\f\r >]/;

function toAsciiLowerCase(value: string): string {
  return value.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/** Start of the next tag or comment, or the end of the document. A lone `<` is text. */
function findMarkup(html: string, from: number): number {
  MARKUP.lastIndex = from;
  return MARKUP.exec(html)?.index ?? html.length;
}

/** Index of the first character from `from` that matches, or the end of the document. */
function skipTo(html: string, from: number, character: RegExp): number {
  let index = from;
  while (index < html.length && !character.test(html[index]!)) index++;
  return index;
}

/**
 * End of the tag whose name ends at `from`, or -1. Only attribute values can be
 * quoted. The attributes are added to `attributes`, without decoding them.
 */
function readTagEnd(html: string, from: number, attributes?: Map<string, string>): number {
  let index = from;
  while (index < html.length) {
    const start = skipTo(html, index, NOT_SPACE_OR_SLASH);
    if (html[start] === ">") return start + 1;
    index = skipTo(html, start + 1, ATTRIBUTE_NAME_END);
    const name = toAsciiLowerCase(html.slice(start, index));
    let value = "";
    index = skipTo(html, index, NOT_SPACE);
    if (html[index] === "=") {
      index = skipTo(html, index + 1, NOT_SPACE);
      const quote = html[index];
      const quoted = quote === '"' || quote === "'";
      const valueStart = quoted ? index + 1 : index;
      index = quoted
        ? html.indexOf(quote, valueStart)
        : skipTo(html, valueStart, ATTRIBUTE_VALUE_END);
      if (index < 0) return -1;
      value = html.slice(valueStart, index);
      if (quoted) index++;
    }
    if (attributes && !attributes.has(name)) attributes.set(name, value);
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
  const token = /<!--|-->|<(\/?)script(?=[\t\n\f\r />])/gi;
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

/** End of the text element whose text starts at `from`, after its end tag, or -1. */
function findTextElementEnd(html: string, tagName: string, from: number): number {
  const close = new RegExp(`</${tagName}(?=[\\t\\n\\f\\r />])`, "gi");
  close.lastIndex = from;
  const start = tagName === "script" ? findScriptClose(html, from) : close.exec(html)?.index ?? -1;
  return start < 0 ? -1 : readTagEnd(html, start + 2 + tagName.length);
}

interface Tag {
  readonly name: string;
  readonly isEnd: boolean;
  readonly isSelfClosing: boolean;
  readonly attributes: Readonly<Record<string, string>>;
  readonly start: number;
  /** End of the element for an element that only holds text, else of the tag. */
  readonly end: number;
}

/**
 * Read the tag or comment at `start`. Returns its end for a comment, and
 * nothing if it never ends.
 */
function readMarkup(html: string, start: number, isForeign: boolean): Tag | number | undefined {
  if (html.startsWith("<!--", start)) {
    const end = findCommentEnd(html, start);
    return end < 0 ? undefined : end;
  }
  TAG_NAME.lastIndex = start;
  const match = TAG_NAME.exec(html);
  if (!match) {
    const end = html.indexOf(">", start);
    return end < 0 ? undefined : end + 1;
  }

  const name = toAsciiLowerCase(match[2]!);
  const isEnd = match[1] === "/";
  const attributes = new Map<string, string>();
  const tagEnd = readTagEnd(html, start + match[0].length, attributes);
  if (tagEnd < 0) return undefined;
  const isSelfClosing = html[tagEnd - 2] === "/";
  // Within SVG and MathML a tag such as `<title/>` is a complete element.
  const holdsText = !isEnd && TEXT_ELEMENTS.has(name) && !(isForeign && isSelfClosing);
  const end = holdsText ? findTextElementEnd(html, name, tagEnd) : tagEnd;
  if (end < 0) return undefined;
  return { name, isEnd, isSelfClosing, attributes: Object.fromEntries(attributes), start, end };
}

/** Find the end tag of the body whose content starts at `from`. */
function findBodyEnd(html: string, from: number): number | undefined {
  let templates = 0;
  let foreign = 0;
  for (let index = findMarkup(html, from); index < html.length;) {
    const tag = readMarkup(html, index, foreign > 0);
    if (tag === undefined) return undefined;
    if (typeof tag !== "number") {
      const change = tag.isEnd ? -1 : 1;
      if (tag.name === "template") {
        templates = Math.max(0, templates + change);
      } else if ((tag.name === "svg" || tag.name === "math") && !tag.isSelfClosing) {
        foreign = Math.max(0, foreign + change);
      } else if (tag.name === "body" && tag.isEnd && templates === 0) {
        return tag.start;
      }
    }
    index = findMarkup(html, typeof tag === "number" ? tag : tag.end);
  }
  return undefined;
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
  let templates = 0;
  // A byte order mark can only start the document.
  let index = html.startsWith("\ufeff") ? 1 : 0;

  const withBody = (contentEnd: number, bodyStart: number): DocumentStructure => ({
    hasHead,
    headEnd: headEnd ?? contentEnd,
    bodyStart,
    bodyEnd: findBodyEnd(html, bodyStart),
    headElements,
  });

  while (index < html.length) {
    const start = findMarkup(html, index);
    if (templates === 0) {
      const text = skipTo(html, index, NOT_SPACE);
      if (text < start) return withBody(text, text);
    }
    const tag = start < html.length ? readMarkup(html, start, false) : undefined;
    if (tag === undefined) break;
    if (typeof tag === "number") {
      index = tag;
      continue;
    }
    index = tag.end;

    if (tag.name === "template") {
      templates = Math.max(0, templates + (tag.isEnd ? -1 : 1));
    } else if (templates > 0 || (tag.name === "html" && !tag.isEnd)) {
      continue;
    } else if (tag.name === "head") {
      hasHead = true;
      if (tag.isEnd) headEnd ??= start;
    } else if (tag.isEnd) {
      if (BODY_END_TAGS.has(tag.name)) return withBody(start, start);
    } else if (tag.name === "body") {
      return withBody(start, tag.end);
    } else if (!HEAD_ELEMENTS.has(tag.name)) {
      return withBody(start, start);
    } else if (headEnd === undefined) {
      headElements.push({ tagName: tag.name, attributes: tag.attributes, start, end: tag.end });
    }
  }

  return { hasHead, headEnd, bodyStart: undefined, bodyEnd: undefined, headElements };
}

/** Add markup at the end of the document's own head. */
export function insertAtHeadEnd(html: string, markup: string): string {
  const { hasHead, headEnd } = readDocumentStructure(html);
  if (!hasHead || headEnd === undefined) return html;
  return `${html.slice(0, headEnd)}${markup}\n${html.slice(headEnd)}`;
}
