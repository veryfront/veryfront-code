/**
 * ext-content-mdx: ContentProcessor implementation backed by MDX + remark/rehype.
 *
 * Provides the `ContentProcessor` contract:
 *  - `compileMdx(options)` runs @mdx-js/mdx through Veryfront's remark +
 *    rehype plugin stack and returns compiled ESM plus extracted headings
 *    and frontmatter.
 *  - `compileMarkdown(options)` runs a unified markdown pipeline
 *    (remark-parse to remark-rehype to rehype-sanitize to rehype-stringify)
 *    producing sanitized HTML wrapped in a React component.
 *
 * Core's `src/transforms/md/compiler` and `src/transforms/mdx/compiler`
 * resolve this contract at call time. When the extension is not installed,
 * core throws an actionable install message (see
 * `src/extensions/recommendations.ts`).
 *
 * @module extensions/ext-content-mdx
 */

import type { ExtensionFactory } from "veryfront/extensions";
import type {
  ContentCompileOptions,
  ContentPlugin,
  ContentProcessingResult,
  ContentProcessor,
} from "veryfront/extensions/content";
import { getRehypePlugins, getRemarkPlugins } from "./plugins/plugin-loader.ts";

// Every server start loads this entry, also for projects without Markdown. The
// compilers and their syntax highlighters load on first compile instead, which
// keeps about 125 ms of module evaluation out of compiled-binary startup.
type MdxCompileModule = typeof import("./compiler/mdx-compile.ts");
type MarkdownCompileModule = typeof import("./compiler/markdown-compile.ts");

let mdxCompileModule: Promise<MdxCompileModule> | undefined;
let markdownCompileModule: Promise<MarkdownCompileModule> | undefined;

function loadMdxCompile(): Promise<MdxCompileModule> {
  mdxCompileModule ??= import("./compiler/mdx-compile.ts").catch((error) => {
    mdxCompileModule = undefined;
    throw error;
  });
  return mdxCompileModule;
}

function loadMarkdownCompile(): Promise<MarkdownCompileModule> {
  markdownCompileModule ??= import("./compiler/markdown-compile.ts").catch((error) => {
    markdownCompileModule = undefined;
    throw error;
  });
  return markdownCompileModule;
}

class MdxContentProcessor implements ContentProcessor {
  async compileMdx(options: ContentCompileOptions): Promise<ContentProcessingResult> {
    return (await loadMdxCompile()).compileMdx(options);
  }
  async compileMarkdown(options: ContentCompileOptions): Promise<ContentProcessingResult> {
    return (await loadMarkdownCompile()).compileMarkdown(options);
  }
  getRemarkPlugins(): ContentPlugin[] {
    return getRemarkPlugins() as ContentPlugin[];
  }
  getRehypePlugins(): ContentPlugin[] {
    return getRehypePlugins() as ContentPlugin[];
  }
}

const extMdx: ExtensionFactory = () => {
  const impl = new MdxContentProcessor();
  return {
    name: "ext-content-mdx",
    version: "0.1.0",
    contracts: {
      provides: ["ContentProcessor"],
    },
    capabilities: [],
    setup(ctx) {
      ctx.provide("ContentProcessor", impl);
      ctx.logger.debug("[ext-content-mdx] ContentProcessor registered");
    },
    teardown() {
      // No resources to release.
    },
  };
};

export default extMdx;
export { MdxContentProcessor };
