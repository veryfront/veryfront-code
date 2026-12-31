import { extract } from "#veryfront/compat/std/front-matter-yaml.ts";

export interface FrontmatterExtractionResult {
  body: string;
  frontmatter: Record<string, unknown>;
  /** Literal declarations extracted as page metadata. */
  exportBindings?: string[];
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

function parseExportValue(rawValue: string): unknown {
  if (rawValue === "true") return true;
  if (rawValue === "false") return false;
  if (rawValue === "null") return null;
  if (/^\d+(?:\.\d+)?$/.test(rawValue)) return Number.parseFloat(rawValue);

  return rawValue.replace(/^['"`]|['"`]$/g, "");
}

function extractExportConstants(
  body: string,
  mode: "preserve" | "mdx" | "markdown",
): { body: string; exports: Record<string, unknown> } {
  const exportRegex =
    /^export\s+const\s+(\w+)\s*=\s*(['"`][^'"`\n]*['"`]|\d+(?:\.\d+)?|true|false|null)\s*(?:;\s*)?$/gm;

  const codeRanges: Array<[number, number]> = [];
  let fence: { marker: string; start: number } | undefined;
  for (const match of body.matchAll(/^.*$/gm)) {
    const line = match[0];
    const offset = match.index;
    if (fence) {
      const closing = /^ {0,3}(?:> ?)*(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (closing?.[0] === fence.marker[0] && closing.length >= fence.marker.length) {
        codeRanges.push([fence.start, offset + line.length]);
        fence = undefined;
      }
    } else {
      const opening = /^ {0,3}(?:(?:> ?|[-+*] |\d+[.)] ))*(`{3,}|~{3,})(.*)$/.exec(line);
      if (opening && !(opening[1]!.startsWith("`") && opening[2]!.includes("`"))) {
        fence = { marker: opening[1]!, start: offset };
      }
    }
  }
  if (fence) codeRanges.push([fence.start, body.length]);
  const exports: Record<string, unknown> = {};
  const extractedBody = body.replace(exportRegex, (declaration, key, rawValue, offset) => {
    if (codeRanges.some(([start, end]) => offset >= start && offset < end)) return declaration;
    exports[key] = parseExportValue(rawValue);
    if (mode === "markdown") return "";
    const prefix = mode === "mdx" && offset > 0 && !/\n[ \t]*\r?\n$/.test(body.slice(0, offset))
      ? "\n"
      : "";
    // MDX ESM blocks end at a blank line, including before an adjacent heading.
    if (
      mode !== "mdx" || /\n[ \t]*\r?\n/.test(declaration) ||
      offset + declaration.length === body.length
    ) {
      return prefix + declaration;
    }
    return prefix + declaration + (declaration.endsWith("\n") ? "\n" : "\n\n");
  });
  return { body: extractedBody, exports };
}

export function extractFrontmatter(
  content: string,
  providedFrontmatter?: Record<string, unknown>,
  exportMode: "preserve" | "mdx" | "markdown" = "preserve",
): FrontmatterExtractionResult {
  const { body: yamlBody, frontmatter: yamlFrontmatter } = extractYamlFrontmatter(content);

  const { body, exports } = extractExportConstants(yamlBody, exportMode);

  const frontmatter: Record<string, unknown> = {
    ...yamlFrontmatter,
    ...(providedFrontmatter ?? {}),
    ...exports,
  };

  return { body, frontmatter, exportBindings: Object.keys(exports) };
}
