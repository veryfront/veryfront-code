import { rendererLogger } from "#veryfront/utils";
import { resolve as resolveContract } from "#veryfront/extensions/contracts.ts";
import type {
  CompilationMode,
  CompilationTarget,
  ContentProcessingResult,
  ContentProcessor,
} from "#veryfront/extensions/content/index.ts";
import { snapshotVeryfrontError } from "#veryfront/errors/types.ts";
import {
  MARKDOWN_COMPILE_ERROR,
  MDX_COMPILE_ERROR,
  RENDER_ERROR,
  VeryfrontError,
} from "#veryfront/errors";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { isFrontmatterSyntaxError } from "./frontmatter-extractor.ts";

const logger = rendererLogger.component("mdx-compiler");

/** Compiled MDX reads the overrides of the nearest `MDXProvider` from here. */
const MDX_PROVIDER_IMPORT_SOURCE = "veryfront/mdx";

const ObjectPrototypeHasOwnProperty = Object.prototype.hasOwnProperty;
const ReflectApply = Reflect.apply;
const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;

function readOwnDataProperty(value: unknown, key: PropertyKey): unknown {
  if (typeof value !== "object" || value === null) return undefined;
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

function getMdxSourceDiagnostic(error: unknown) {
  if (typeof error !== "object" || error === null) return undefined;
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
    return { fields: { rule, bodyLine: line, column }, wrap: true };
  }
  // The parser sees the extracted body. Missing positions prevent wrapping,
  // but the parser message can still quote the source.
  return { fields: { rule }, wrap: false };
}

/** Only syntax parsers establish a project error. Plugin diagnostics also need log redaction. */
export function isMdxSyntaxError(error: unknown): boolean {
  const wrapped = snapshotVeryfrontError(error);
  if (wrapped && wrapped.slug !== MDX_COMPILE_ERROR.slug) return false;
  const cause = wrapped ? wrapped.cause : error;
  if (isFrontmatterSyntaxError(cause)) return true;

  const source = readOwnDataProperty(cause, "source");
  const rule = readOwnDataProperty(cause, "ruleId");
  return (source === "mdast-util-mdx-jsx" || source === "micromark-extension-mdx-jsx" ||
    source === "micromark-extension-mdx-expression" ||
    source === "micromark-extension-mdxjs-esm") &&
    typeof rule === "string" && rule.length > 0;
}

/** Render failures retain the original in context.error or cause. */
export function contentSourceDiagnostic(error: unknown) {
  // Bound the walk even for cyclic or hostile error chains.
  for (let depth = 0; depth < 8 && error != null; depth++) {
    const wrapped = snapshotVeryfrontError(error);
    if (!wrapped) return getMdxSourceDiagnostic(error)?.fields;
    if (wrapped.slug === MDX_COMPILE_ERROR.slug || wrapped.slug === MARKDOWN_COMPILE_ERROR.slug) {
      return getMdxSourceDiagnostic(wrapped.cause)?.fields ?? { rule: wrapped.slug };
    }
    error = wrapped.slug === RENDER_ERROR.slug
      ? readOwnDataProperty(wrapped.context, "error") ?? wrapped.cause
      : wrapped.cause;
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
          providerImportSource: MDX_PROVIDER_IMPORT_SOURCE,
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
