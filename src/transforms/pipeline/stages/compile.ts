import { serverClientBoundaryScope } from "#veryfront/rendering/rsc/server-jsx/config.ts";
import {
  registerClientExports,
  SERVER_JSX_IMPORT_SOURCE,
} from "#veryfront/rendering/rsc/server-jsx/source.ts";
import { getEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { rendererLogger } from "#veryfront/utils";
import { COMPILATION_ERROR } from "#veryfront/errors";
import { getErrorCollector } from "#veryfront/observability/error-collector.ts";
import { upgradeImportAssertions } from "../../esm/import-attributes.ts";
import { replaceSpecifiers } from "../../esm/lexer.ts";
import {
  ESBUILD_SUPPORTED_FEATURES,
  getLoaderFromPath,
  isGeneratedContentOutput,
} from "../../esm/transform-utils.ts";
import {
  isEsbuildSourceDiagnostic,
  isSourceCheckError,
  recordProjectSourceDiagnostic,
} from "../../shared/source-diagnostics.ts";
import { isFrameworkSourcePath } from "#veryfront/platform/compat/framework-source-resolver.ts";
import { type TransformContext, type TransformPlugin, TransformStage } from "../types.ts";

const logger = rendererLogger.component("esm-transform");
const SOURCE_MAP_SUFFIX =
  /(^|\r?\n)[\t ]*\/\/[#@][\t ]*sourceMappingURL=[^"'`\s]+[\t ]*(?:\r?\n)?$/;

function appendBeforeSourceMap(code: string, addition: string): string {
  const match = SOURCE_MAP_SUFFIX.exec(code);
  if (match?.index === undefined) return code + addition;
  return code.slice(0, match.index) + addition + match[0].slice((match[1] ?? "").length);
}

export const compilePlugin: TransformPlugin = {
  name: "esbuild-compile",
  stage: TransformStage.COMPILE,

  async transform(ctx: TransformContext): Promise<string> {
    const loader = getLoaderFromPath(ctx.filePath);
    const esbuild = await getEsbuild();

    try {
      const instrument = ctx.target === "ssr" && ctx.jsxImportSource === SERVER_JSX_IMPORT_SOURCE;
      const source = instrument
        ? await registerClientExports(
          ctx.code,
          ctx.filePath,
          ctx.projectDir,
          serverClientBoundaryScope(ctx.dependencyPinningSource, ctx.projectId),
        )
        : ctx.code;
      const result = await esbuild.transform(source, {
        tsconfigRaw: ctx.metadata.get("experimentalDecorators") === true
          ? { compilerOptions: { experimentalDecorators: true } }
          : undefined,
        loader,
        format: "esm",
        target: "es2022",
        supported: ESBUILD_SUPPORTED_FEATURES,
        jsx: "automatic",
        jsxImportSource: ctx.jsxImportSource,
        minify: !ctx.dev,
        sourcemap: ctx.dev ? "inline" : false,
        treeShaking: !ctx.dev, // Disable in dev mode to preserve import errors
        keepNames: true,
      });

      // Upgrade the withdrawn `assert` spelling of an import attribute clause
      // to `with`. esbuild is the parser here: it has already resolved JSX and
      // TypeScript, so the output is plain JavaScript the module lexer can
      // anchor to. CSS output is not a module and is left alone.
      let code = loader === "css" ? result.code : await upgradeImportAssertions(result.code);
      const isMdx = ctx.filePath.endsWith(".mdx") || ctx.filePath.endsWith(".md");
      if (instrument && loader !== "css") {
        code = await replaceSpecifiers(
          code,
          (specifier) =>
            (specifier === `${SERVER_JSX_IMPORT_SOURCE}/jsx-runtime` ||
                (isMdx && specifier === "react/jsx-runtime"))
              ? SERVER_JSX_IMPORT_SOURCE
              : null,
        );
      }
      if (
        isMdx &&
        /\bconst\s+MDXLayout\b/.test(code) &&
        !/export\s+\{[^}]*MDXLayout/.test(code)
      ) {
        // Keep esbuild's directive last.
        code = appendBeforeSourceMap(code, "\nexport { MDXLayout };\n");
      }

      return code;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const isMdx = ctx.filePath.endsWith(".mdx");

      const sourcePreview = ctx.code
        .split("\n")
        .slice(0, 10)
        .map((line, i) => `${String(i + 1).padStart(3, " ")}| ${line}`)
        .join("\n");

      logger.error("Transform failed", {
        filePath: ctx.filePath,
        loader,
        sourceLength: ctx.code.length,
        isMdx,
        error: errorMsg,
      });
      logger.error("Source preview (first 10 lines):\n" + sourcePreview);

      getErrorCollector().addCompileError(errorMsg, ctx.filePath);

      const error = COMPILATION_ERROR.create({
        detail: `ESM transform failed for ${ctx.filePath} (loader: ${loader}): ${errorMsg}`,
        cause: err,
        context: {
          tenantBuildFailure: !isGeneratedContentOutput(ctx.filePath) &&
            (isEsbuildSourceDiagnostic(err) || isSourceCheckError(err)),
        },
      });
      if (isEsbuildSourceDiagnostic(err) && !isFrameworkSourcePath(ctx.filePath)) {
        recordProjectSourceDiagnostic(error, err, ctx.filePath, ctx.projectDir);
      }
      throw error;
    }
  },
};
