import { extract } from "#veryfront/compat/std/front-matter-yaml.ts";

export interface FrontmatterExtractionResult {
  body: string;
  frontmatter: Record<string, unknown>;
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

function extractExportConstants(body: string): { body: string; exports: Record<string, unknown> } {
  const exportRegex =
    /^export\s+const\s+(\w+)\s*=\s*(['"`][^'"`\n]*['"`]|\d+(?:\.\d+)?|true|false|null)\s*(?:;\s*)?$/gm;

  const exports: Record<string, unknown> = {};
  const exportLines: string[] = [];
  let fence: string | undefined;
  for (const line of body.split(/\r?\n/)) {
    const delimiter = /^ {0,3}(?:(?:>[ \t]?|(?:[-+*]|\d+[.)])[ \t]+) {0,3})*(`{3,}|~{3,})(.*)$/
      .exec(line);
    if (fence) {
      exportLines.push("\0");
      // A closing fence uses the same character and at least the opening length.
      if (
        delimiter && delimiter[1]![0] === fence[0] &&
        delimiter[1]!.length >= fence.length && delimiter[2]!.trim() === ""
      ) fence = undefined;
      continue;
    }
    if (delimiter && (delimiter[1]![0] === "~" || !delimiter[2]!.includes("`"))) {
      exportLines.push("\0");
      fence = delimiter[1];
      continue;
    }

    exportLines.push(line);
  }

  const exportSource = exportLines.join("\n");
  let match: RegExpExecArray | null;
  while ((match = exportRegex.exec(exportSource)) !== null) {
    const key = match[1];
    const rawValue = match[2];
    if (key && rawValue) exports[key] = parseExportValue(rawValue);
  }

  return { body, exports };
}

export function extractFrontmatter(
  content: string,
  providedFrontmatter?: Record<string, unknown>,
): FrontmatterExtractionResult {
  const { body: yamlBody, frontmatter: yamlFrontmatter } = extractYamlFrontmatter(content);

  const { body, exports } = extractExportConstants(yamlBody);

  const frontmatter: Record<string, unknown> = {
    ...yamlFrontmatter,
    ...(providedFrontmatter ?? {}),
    ...exports,
  };

  return { body, frontmatter };
}
