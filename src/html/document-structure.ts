/** An element that the author placed in the document's head. */
export interface DocumentHeadElement {
  readonly tagName: string;
  /** As written, without decoding their values. */
  readonly attributes: Readonly<Record<string, string>>;
  readonly start: number;
  readonly end: number;
}

/** Where a start tag that the author wrote starts and ends. */
export interface DocumentTag {
  readonly start: number;
  readonly end: number;
}

/** Positions in a full HTML document, as a browser reads them. */
export interface DocumentStructure {
  readonly htmlTag: DocumentTag | undefined;
  readonly headTag: DocumentTag | undefined;
  readonly bodyTag: DocumentTag | undefined;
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
const FOREIGN_ELEMENTS = new Set(["math", "svg"]);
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

/** An attribute of a start tag. Its value is as written, without decoding it. */
export interface TagAttribute {
  readonly name: string;
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

/** The attributes of a start tag, without decoding their values. The first of a repeated name wins, as in a browser. */
export function readTagAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  readTagEnd(tag, skipTo(tag, 1, ATTRIBUTE_NAME_END), ({ name, value }) => {
    if (!attributes.has(name)) attributes.set(name, value);
  });
  return attributes;
}

/** Read the attribute value at `from`, or nothing if its quote never closes. */
function readAttributeValue(
  html: string,
  from: number,
): { readonly value: string; readonly end: number } | undefined {
  const quote = html[from];
  if (quote !== '"' && quote !== "'") {
    const end = skipTo(html, from, ATTRIBUTE_VALUE_END);
    return { value: html.slice(from, end), end };
  }
  const end = html.indexOf(quote, from + 1);
  return end < 0 ? undefined : { value: html.slice(from + 1, end), end: end + 1 };
}

/**
 * End of the tag whose name ends at `from`, or -1. Only attribute values can be
 * quoted.
 */
function readTagEnd(
  html: string,
  from: number,
  onAttribute?: (attribute: TagAttribute) => void,
): number {
  let index = from;
  while (index < html.length) {
    const start = skipTo(html, index, NOT_SPACE_OR_SLASH);
    if (html[start] === ">") return start + 1;
    const nameEnd = skipTo(html, start + 1, ATTRIBUTE_NAME_END);
    const name = toAsciiLowerCase(html.slice(start, nameEnd));
    index = skipTo(html, nameEnd, NOT_SPACE);
    let value = "";
    let end = nameEnd;
    if (html[index] === "=") {
      const attribute = readAttributeValue(html, skipTo(html, index + 1, NOT_SPACE));
      if (!attribute) return -1;
      value = attribute.value;
      end = attribute.end;
      index = end;
    }
    onAttribute?.({ name, value, start, end });
  }
  return -1;
}

/** Find the attribute that a browser uses for `name` in the text between a tag's name and its `>`. */
export function findTagAttribute(attributes: string, name: string): TagAttribute | undefined {
  let found: TagAttribute | undefined;
  readTagEnd(`${attributes}>`, 0, (attribute) => {
    if (attribute.name === name) found ??= attribute;
  });
  return found;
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
  const token = /<!--|>|<(\/?)script(?=[\t\n\f\r />])/gi;
  token.lastIndex = from;
  let state: "text" | "comment" | "nested" = "text";
  for (let match = token.exec(html); match; match = token.exec(html)) {
    if (match[0] === ">") {
      // Within a script only `-->` ends a comment, `--!>` does not.
      if (html.endsWith("--", match.index)) state = "text";
    } else if (match[0] === "<!--") {
      if (state === "text") state = "comment";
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
  const tagEnd = readTagEnd(html, start + match[0].length, ({ name, value }) => {
    if (!attributes.has(name)) attributes.set(name, value);
  });
  if (tagEnd < 0) return undefined;
  const isSelfClosing = html[tagEnd - 2] === "/";
  // Within SVG and MathML a tag such as `<title/>` is a complete element.
  const holdsText = !isEnd && TEXT_ELEMENTS.has(name) && !(isForeign && isSelfClosing);
  const end = holdsText ? findTextElementEnd(html, name, tagEnd) : tagEnd;
  if (end < 0) return undefined;
  return { name, isEnd, isSelfClosing, attributes: Object.fromEntries(attributes), start, end };
}

/** Number of open elements after a start or end tag of that element. */
function depthAfter(tag: Tag, depth: number): number {
  return Math.max(0, depth + (tag.isEnd ? -1 : 1));
}

/** Find the end tag of the body whose content starts at `from`. */
function findBodyEnd(html: string, from: number): number | undefined {
  let templates = 0;
  let foreign = 0;
  let index = findMarkup(html, from);
  while (index < html.length) {
    const tag = readMarkup(html, index, foreign > 0);
    if (tag === undefined) return undefined;
    if (typeof tag === "number") {
      index = findMarkup(html, tag);
      continue;
    }
    if (tag.name === "body" && tag.isEnd && templates === 0) return tag.start;
    if (tag.name === "template") templates = depthAfter(tag, templates);
    if (FOREIGN_ELEMENTS.has(tag.name) && !tag.isSelfClosing) foreign = depthAfter(tag, foreign);
    index = findMarkup(html, tag.end);
  }
  return undefined;
}

interface HeadState {
  html?: DocumentTag;
  head?: DocumentTag;
  body?: DocumentTag;
  readonly elements: DocumentHeadElement[];
  hasHead: boolean;
  end: number | undefined;
  templates: number;
}

/** Add a tag before the body to `head`. Returns where the body starts if the tag starts it. */
function readHeadTag(head: HeadState, tag: Tag): number | undefined {
  const { name, isEnd, attributes, start, end } = tag;
  if (name === "template") {
    head.templates = depthAfter(tag, head.templates);
    return undefined;
  }
  if (head.templates > 0) return undefined;
  if (name === "head") {
    head.hasHead = true;
    if (isEnd) head.end ??= start;
    else head.head ??= { start, end };
    return undefined;
  }
  if (isEnd) return BODY_END_TAGS.has(name) ? start : undefined;
  if (name === "html") {
    head.html ??= { start, end };
    return undefined;
  }
  if (name === "body") {
    head.body = { start, end };
    return end;
  }
  if (!HEAD_ELEMENTS.has(name)) return start;
  if (head.end === undefined) head.elements.push({ tagName: name, attributes, start, end });
  return undefined;
}

/**
 * Find where the head and body of a full HTML document start and end. Text in
 * scripts, styles, comments and attributes that looks like a tag is skipped. An
 * element that does not belong in the head ends it, as it does in a browser.
 */
export function readDocumentStructure(html: string): DocumentStructure {
  const head: HeadState = { elements: [], hasHead: false, end: undefined, templates: 0 };
  const tags = () => ({ htmlTag: head.html, headTag: head.head, bodyTag: head.body });
  const withBody = (contentEnd: number, bodyStart: number): DocumentStructure => ({
    ...tags(),
    hasHead: head.hasHead,
    headEnd: head.end ?? contentEnd,
    bodyStart,
    bodyEnd: findBodyEnd(html, bodyStart),
    headElements: head.elements,
  });

  // A byte order mark can only start the document.
  let index = html.startsWith("\ufeff") ? 1 : 0;
  while (index < html.length) {
    const start = findMarkup(html, index);
    const text = head.templates > 0 ? start : skipTo(html, index, NOT_SPACE);
    if (text < start) return withBody(text, text);

    const tag = readMarkup(html, start, false);
    if (tag === undefined) break;
    if (typeof tag === "number") {
      index = tag;
      continue;
    }
    const bodyStart = readHeadTag(head, tag);
    if (bodyStart !== undefined) return withBody(start, bodyStart);
    index = tag.end;
  }

  return {
    ...tags(),
    hasHead: head.hasHead,
    headEnd: head.end,
    bodyStart: undefined,
    bodyEnd: undefined,
    headElements: head.elements,
  };
}

/** Add markup at the end of the document's own head. */
export function insertAtHeadEnd(html: string, markup: string): string {
  const { hasHead, headEnd } = readDocumentStructure(html);
  if (!hasHead || headEnd === undefined) return html;
  return `${html.slice(0, headEnd)}${markup}\n${html.slice(headEnd)}`;
}

const HEAD_MARKER_PATTERN = /<div\b[^>]*\sdata-veryfront-head="1"[^>]*><\/div>/y;

/**
 * A `<Head>` leaves an empty marker where it was rendered. Within the head of a
 * document a browser would end the head there, so move it into the body.
 */
export function moveHeadMarkersIntoBody(html: string): string {
  let markers = "";
  let rest = html;
  for (;;) {
    const { headEnd, bodyStart } = readDocumentStructure(rest);
    if (bodyStart === undefined) return html;
    // The body has its own opening tag, so the next marker is already inside it.
    if (bodyStart !== headEnd) return rest.slice(0, bodyStart) + markers + rest.slice(bodyStart);
    HEAD_MARKER_PATTERN.lastIndex = bodyStart;
    const marker = HEAD_MARKER_PATTERN.exec(rest)?.[0];
    if (!marker) return rest.slice(0, bodyStart) + markers + rest.slice(bodyStart);
    markers += marker;
    rest = rest.slice(0, bodyStart) + rest.slice(bodyStart + marker.length);
  }
}
