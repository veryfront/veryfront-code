import { compileContent } from "../../mdx/compiler/index.ts";
import { isMDX, isSSR } from "../context.ts";
import { type TransformContext, type TransformPlugin, TransformStage } from "../types.ts";

export const parsePlugin: TransformPlugin = {
  name: "parse-mdx",
  stage: TransformStage.PARSE,
  condition: isMDX,

  async transform(ctx: TransformContext): Promise<string> {
    const ssr = isSSR(ctx);
    // Without a module server, let the shared resolver handle project imports
    // like TSX. Release builds cannot resolve MDX filesystem URLs or .tsx.js.
    const preserveImports = ssr ? ctx.ssrImports === "references" : !ctx.moduleServerUrl;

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
