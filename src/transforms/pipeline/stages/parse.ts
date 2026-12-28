import { compileContent } from "../../mdx/compiler/index.ts";
import { isMDX, isSSR } from "../context.ts";
import { type TransformContext, type TransformPlugin, TransformStage } from "../types.ts";

export const parsePlugin: TransformPlugin = {
  name: "parse-mdx",
  stage: TransformStage.PARSE,
  condition: isMDX,

  async transform(ctx: TransformContext): Promise<string> {
    const ssr = isSSR(ctx);
    // Let the shared browser resolver handle project imports just like TSX.
    // Premature rewriting loses relative paths and duplicates module prefixes.
    const preserveImports = !ssr || ctx.ssrImports === "references";

    const result = await compileContent(
      ctx.dev ? "development" : "production",
      ctx.projectDir,
      ctx.code,
      undefined,
      ctx.filePath,
      ssr ? "server" : "browser",
      ssr ? undefined : ctx.moduleServerUrl,
      undefined,
      preserveImports ? true : undefined,
    );

    if (result.frontmatter) {
      ctx.metadata.set("frontmatter", result.frontmatter);
    }

    return result.compiledCode;
  },
};
