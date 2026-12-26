import { rendererLogger } from "#veryfront/utils";
import { resolve as resolveContract } from "#veryfront/extensions/contracts.ts";
import type {
  CompilationMode,
  CompilationTarget,
  ContentProcessingResult,
  ContentProcessor,
} from "#veryfront/extensions/content/index.ts";
import { MDX_COMPILE_ERROR, VeryfrontError } from "#veryfront/errors";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { isFrontmatterSyntaxError } from "./frontmatter-extractor.ts";

const logger = rendererLogger.component("mdx-compiler");
const ObjectPrototypeHasOwnProperty = Object.prototype.hasOwnProperty;
const ReflectApply = Reflect.apply;
const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;

function readOwnDataProperty(value: Error, key: PropertyKey): unknown {
  try {
    const descriptor = ReflectGetOwnPropertyDescriptor(value, key);
    if (
      descriptor !== undefined &&
      ReflectApply(ObjectPrototypeHasOwnProperty, descriptor, ["value"]) === true
    ) {
      return descriptor.value;
    }
  } catch {
    // A hostile proxy cannot provide trusted source-diagnostic evidence.
  }
  return undefined;
}

function getMdxSourceDiagnostic(error: Error) {
  // The extractor marks YAML syntax errors at the throw site. Providers do
  // not expose a common position, and their messages can quote the source.
  if (isFrontmatterSyntaxError(error)) {
    return { fields: { rule: "frontmatter" }, wrap: true };
  }

  const source = readOwnDataProperty(error, "source");
  const ruleId = readOwnDataProperty(error, "ruleId");
  if (
    typeof source !== "string" ||
    !/(?:^|-)mdx(?:-|$)|micromark|remark|recma|rehype/.test(source) ||
    typeof ruleId !== "string"
  ) return undefined;

  const line = readOwnDataProperty(error, "line");
  const column = readOwnDataProperty(error, "column");
  const rule = /^[a-z][a-z0-9-]{0,63}$/.test(ruleId) ? ruleId : "mdx";
  if (Number.isSafeInteger(line) && Number.isSafeInteger(column)) {
    return { fields: { rule, line, column }, wrap: true };
  }
  // A standalone unclosed tag can lack a position. Keep the original
  // exception for callers while keeping the tag name out of the log.
  if (source === "mdast-util-mdx-jsx" && ruleId === "end-tag-mismatch") {
    return { fields: { rule }, wrap: false };
  }
  return undefined;
}

export function compileMDXRuntime(
  mode: CompilationMode,
  projectDir: string,
  content: string,
  frontmatter?: Record<string, unknown>,
  filePath?: string,
  target: CompilationTarget = "server",
  baseUrl?: string,
  studioEmbed?: boolean,
  preserveImports?: boolean,
): Promise<ContentProcessingResult> {
  return withSpan(
    "transforms.compileMDXRuntime",
    async () => {
      try {
        const processor = resolveContract<ContentProcessor>("ContentProcessor");
        return await processor.compileMdx({
          mode,
          projectDir,
          content,
          frontmatter,
          filePath,
          target,
          baseUrl,
          studioEmbed,
          ...(preserveImports === undefined ? {} : { preserveImports }),
        });
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        const diagnostic = getMdxSourceDiagnostic(err);
        logger.error("Compilation failed:", diagnostic?.fields ?? err);
        if (!diagnostic?.wrap || err instanceof VeryfrontError) throw err;

        throw MDX_COMPILE_ERROR.create({
          detail: `MDX compilation error: ${err.message} | file: ${filePath ?? "<memory>"}`,
          cause: err,
        });
      }
    },
    {
      "mdx.filePath": filePath ?? "memory",
      "mdx.target": target,
      "mdx.contentLength": content.length,
    },
  );
}
