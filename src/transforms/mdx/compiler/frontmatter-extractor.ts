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

function listIndentation(line: string, indent: number, previous: number): number {
  const prefix = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})+/.exec(line)?.[0];
  return prefix?.length ?? (indent < previous ? 0 : previous);
}

// Only declarations at column zero are metadata. A list fence ends at
// dedent, even without an explicit closing marker. Quoted fences have a
// ">" prefix and cannot contain a declaration at column zero.
function fencedRanges(body: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let fence: CodeFence | undefined;
  let listIndent = 0;
  for (const { 0: line, index } of body.matchAll(/^.*$/gm)) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (fence && indent >= fence.indent) {
      if (closesFence(line, indent, fence)) {
        ranges.push([fence.start, index + line.length]);
        fence = undefined;
      }
      continue;
    }
    if (fence) ranges.push([fence.start, index]);
    listIndent = listIndentation(line, indent, listIndent);
    fence = openingFence(line, index, listIndent);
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
  const ranges = yamlBody.includes("export") ? fencedRanges(yamlBody) : [];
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
