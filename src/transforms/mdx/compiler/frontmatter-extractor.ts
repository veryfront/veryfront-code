import { extract } from "#veryfront/compat/std/front-matter-yaml.ts";

export interface FrontmatterExtractionResult {
  body: string;
  frontmatter: Record<string, unknown>;
  /** Offsets in the YAML-free MDX body, before import rewriting. */
  exportBindings?: Array<{ name: string; start: number; end: number }>;
}

const FRONTMATTER_SYNTAX_ERROR = Symbol.for("veryfront.transforms.mdx.frontmatter-syntax-error");
const ObjectDefineProperty = Object.defineProperty;
const ObjectPrototypeHasOwnProperty = Object.prototype.hasOwnProperty;
const ReflectApply = Reflect.apply;
const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;

/** Return true when an error came from MDX or Markdown YAML frontmatter parsing. */
export function isFrontmatterSyntaxError(error: unknown): error is SyntaxError {
  try {
    if (!(error instanceof SyntaxError)) return false;
    const descriptor = ReflectGetOwnPropertyDescriptor(error, FRONTMATTER_SYNTAX_ERROR);
    return descriptor !== undefined &&
      ReflectApply(ObjectPrototypeHasOwnProperty, descriptor, ["value"]) === true &&
      descriptor.value === true;
  } catch {
    return false;
  }
}

function createFrontmatterSyntaxError(cause: SyntaxError): SyntaxError {
  const error = new SyntaxError(`Invalid YAML frontmatter: ${cause.message}`, { cause });
  ObjectDefineProperty(error, FRONTMATTER_SYNTAX_ERROR, { value: true });
  return error;
}

function extractYamlFrontmatter(content: string): FrontmatterExtractionResult {
  if (!content.trim().startsWith("---")) return { body: content, frontmatter: {} };

  let extracted;
  try {
    extracted = extract(content);
  } catch (error) {
    if (error instanceof SyntaxError) throw createFrontmatterSyntaxError(error);
    throw error;
  }

  return {
    body: extracted.body,
    frontmatter: extracted.attrs as Record<string, unknown>,
  };
}

function parseExportValue(rawValue: string): string | number | boolean | null | undefined {
  if (rawValue === "true") return true;
  if (rawValue === "false") return false;
  if (rawValue === "null") return null;
  if (/^\d+(?:\.\d+)?$/.test(rawValue)) return Number.parseFloat(rawValue);

  if (/^['"`]/.test(rawValue)) return rawValue.slice(1, -1);
  return undefined;
}

interface CodeFence {
  marker: string;
  start: number;
  indent: number;
}

function openingFence(line: string, start: number, indent: number): CodeFence | undefined {
  const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.slice(indent));
  if (!opening) return undefined;
  const marker = opening[1]!;
  if (marker.startsWith("`") && opening[2]!.includes("`")) return undefined;
  return { marker, start, indent };
}

function closesFence(line: string, indent: number, fence: CodeFence): boolean {
  const closing = line.trim();
  return indent <= fence.indent + 3 && closing.startsWith(fence.marker) &&
    /^(`+|~+)$/.test(closing);
}

function finishFence(
  line: string,
  index: number,
  indent: number,
  fence: CodeFence,
  ranges: Array<[number, number]>,
): CodeFence | undefined {
  if (!closesFence(line, indent, fence)) return fence;
  ranges.push([fence.start, index + line.length]);
  return undefined;
}

function listIndentation(line: string, indent: number, previous: number): number {
  const prefix = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})+/.exec(line)?.[0];
  return prefix?.length ?? (indent < previous ? 0 : previous);
}

// CommonMark HTML blocks end at a delimiter (types 1-5) or a blank line
// (types 6-7). Fence-like text inside them is literal HTML content.
function htmlBlockEnd(line: string, paragraph: boolean): RegExp | undefined {
  const text = line.replace(/^ {0,3}/, "");
  const rawTag = /^<(script|pre|style|textarea)(?:\s|>|$)/i.exec(text);
  if (rawTag) return new RegExp(`</${rawTag[1]}>`, "i");
  if (text.startsWith("<!--")) return /--!?>/;
  if (text.startsWith("<?")) return /\?>/;
  if (text.startsWith("<![CDATA[")) return /\]\]>/;
  if (/^<![A-Z]/.test(text)) return />/;
  const tag = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?=[\s/>]|$)/.exec(text)?.[1];
  if (!tag) return undefined;
  if (HTML_BLOCK_TAGS.has(tag.toLowerCase())) return /^\s*$/;
  const attributes = text.slice(text.indexOf(tag) + tag.length);
  return !paragraph && isCompleteTag(attributes) ? /^\s*$/ : undefined;
}

const HTML_BLOCK_TAGS = new Set((
  "address article aside base basefont blockquote body caption center col colgroup dd details dialog " +
  "dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header " +
  "hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p param search " +
  "section summary table tbody td tfoot th thead title tr track ul"
).split(" "));

function isCompleteTag(source: string): boolean {
  let rest = source;
  while (rest && !/^\s*\/?>\s*$/.test(rest)) {
    const attribute = /^\s+[A-Za-z_:][A-Za-z0-9_.:-]*/.exec(rest)?.[0];
    if (!attribute) return false;
    rest = rest.slice(attribute.length);
    if (!/^\s*=/.test(rest)) continue;
    const value = /^\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*")/.exec(rest)?.[0];
    if (!value) return false;
    rest = rest.slice(value.length);
  }
  return rest.length > 0;
}

function advanceHtml(
  line: string,
  current: RegExp | undefined,
  paragraph = false,
): { end?: RegExp; active: boolean } {
  if (current) return { end: current.test(line) ? undefined : current, active: true };
  const end = htmlBlockEnd(line, paragraph);
  return { end: end?.test(line) ? undefined : end, active: end !== undefined };
}

// Blank lines and leaf blocks end paragraphs; ordinary text and inline tags
// continue them, preventing a type-7 HTML block on the next line.
function isParagraphLine(line: string, fence: CodeFence | undefined): boolean {
  return !fence && !/^ {0,3}(?:#{1,6}(?:\s|$)|(?:[-*_]\s*){3,}$|[=-]+\s*$)/.test(line);
}

// Only declarations at column zero are metadata. A list fence ends at
// dedent, even without an explicit closing marker. Quoted fences have a
// ">" prefix and cannot contain a declaration at column zero.
function fencedRanges(body: string, markdown: boolean): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let fence: CodeFence | undefined;
  let listIndent = 0;
  let htmlEnd: RegExp | undefined;
  let paragraph = false;
  for (const { 0: line, index } of body.matchAll(/^.*$/gm)) {
    if (htmlEnd) {
      htmlEnd = advanceHtml(line, htmlEnd).end;
      paragraph = false;
      continue;
    }
    if (!line.trim()) {
      paragraph = false;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (fence && indent >= fence.indent) {
      fence = finishFence(line, index, indent, fence, ranges);
      paragraph = false;
      continue;
    }
    if (fence) ranges.push([fence.start, index]);
    fence = undefined;
    const html = markdown ? advanceHtml(line, undefined, paragraph) : undefined;
    htmlEnd = html?.end;
    if (html?.active) {
      paragraph = false;
      continue;
    }
    listIndent = listIndentation(line, indent, listIndent);
    fence = openingFence(line, index, listIndent);
    paragraph = isParagraphLine(line, fence);
  }
  if (fence) ranges.push([fence.start, body.length]);
  return ranges;
}

export function extractFrontmatter(
  content: string,
  providedFrontmatter?: Record<string, unknown>,
  exportMode: "preserve" | "mdx" | "markdown" = "preserve",
): FrontmatterExtractionResult {
  const { body: yamlBody, frontmatter: yamlFrontmatter } = extractYamlFrontmatter(content);

  const exports: Record<string, unknown> = {};
  const exportBindings: NonNullable<FrontmatterExtractionResult["exportBindings"]> = [];
  const ranges = yamlBody.includes("export")
    ? fencedRanges(yamlBody, exportMode === "markdown")
    : [];
  let range = 0;
  const exportRegex =
    /^export\s+const\s+(\w+)\s*=\s*(['"`][^'"`\n]*['"`]|[\w.]+)(?:\s*;)?[ \t]*$/gm;
  const body = yamlBody.replace(exportRegex, (declaration, key, rawValue, start) => {
    while (range < ranges.length && ranges[range]![1] <= start) range++;
    if (range < ranges.length && ranges[range]![0] <= start) return declaration;
    const value = parseExportValue(rawValue);
    if (value === undefined) return declaration;
    exports[key] = value;
    exportBindings.push({ name: key, start, end: start + declaration.length });
    return exportMode === "markdown" ? "" : declaration;
  });

  const frontmatter: Record<string, unknown> = {
    ...yamlFrontmatter,
    ...(providedFrontmatter ?? {}),
    ...exports,
  };

  return exportMode === "mdx" ? { body, frontmatter, exportBindings } : { body, frontmatter };
}
