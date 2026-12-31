import { wrapWithContext } from "#veryfront/errors";
import { markProjectComponentDiagnostic } from "#veryfront/errors/tenant-classification.ts";
import { isMdxSyntaxError } from "#veryfront/transforms/mdx/compiler/mdx-compiler.ts";
import type { MdxBundle } from "#veryfront/types";
import type { MDXCacheAdapter } from "#veryfront/transforms/mdx/index.ts";
import { assertContentLimit } from "#veryfront/transforms/mdx/compiler/content-limit.ts";
import { SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { Singleflight } from "#veryfront/utils/singleflight.ts";
import { isAbsolute, join } from "#veryfront/compat/path";

export interface MDXCompilerConfig {
  projectDir: string;
  mode: "development" | "production";
  mdxCacheAdapter: MDXCacheAdapter;
  /** Enable node position injection for Studio Navigator */
  studioEmbed?: boolean;
}

type MDXCompileResult = MdxBundle & {
  headings?: Array<{ id: string; text: string; level: number }>;
  nodeMap?: Map<number, unknown>;
};

// Module-level so dedup spans compiler instances: the renderer creates an
// MDXCompiler per render context, and the bundle cache key
// (mdx:<version>:<mode>:<hash of source and seeded frontmatter>) is already
// global, so the flight map can be too.
const compileFlight = new Singleflight<MDXCompileResult>();

export class MDXCompiler {
  constructor(private config: MDXCompilerConfig) {}

  compileMDX(
    content: string,
    frontmatter?: Record<string, unknown>,
    filePath?: string,
  ): Promise<MDXCompileResult> {
    const spanAttrs = {
      "mdx.file_path": filePath ?? "inline",
      "mdx.content_length": content.length,
    };

    return withSpan(
      SpanNames.MDX_COMPILE,
      async () => {
        // Before the content is hashed, and before the shared compile, which
        // someone without a limit may join.
        assertContentLimit(content, frontmatter);
        const cachedBundle = await withSpan(
          SpanNames.MDX_CACHE_GET,
          () => this.config.mdxCacheAdapter.getCachedBundle(content, frontmatter, filePath),
          spanAttrs,
        );

        if (cachedBundle) return cachedBundle;

        // Key includes projectDir and filePath because relative imports are
        // resolved against the file's location: identical source in two
        // places can compile to different modules, so only compiles of the
        // same file may share an in-flight promise. The hash covers the
        // seeded frontmatter, which the compiled body embeds.
        const contentHash = await this.config.mdxCacheAdapter.computeHash(content, frontmatter);
        const flightKey = `mdx:${this.config.projectDir}:${this.config.mode}:${contentHash}:${
          filePath ?? "inline"
        }`;

        return compileFlight.do(
          flightKey,
          () => this.compileAndCache(content, frontmatter, filePath),
        );
      },
      { ...spanAttrs, "mdx.mode": this.config.mode },
    ).then((bundle) =>
      filePath === undefined ? bundle : {
        ...bundle,
        sourcePath: isAbsolute(filePath) ? filePath : join(this.config.projectDir, filePath),
      }
    );
  }

  private async compileAndCache(
    content: string,
    frontmatter?: Record<string, unknown>,
    filePath?: string,
  ): Promise<MDXCompileResult> {
    const { compileContent } = await import("#veryfront/transforms/mdx/compiler/index.ts");

    let bundle: MDXCompileResult;
    try {
      bundle = (await compileContent(
        this.config.mode,
        this.config.projectDir,
        content,
        frontmatter,
        filePath,
        "server",
      )) as MDXCompileResult;
    } catch (error) {
      const wrapped = wrapWithContext(error, "MDX compilation failed", { filePath });
      if (isMdxSyntaxError(error)) markProjectComponentDiagnostic(wrapped);
      throw wrapped;
    }

    try {
      await withSpan(
        SpanNames.MDX_CACHE_SET,
        () => this.config.mdxCacheAdapter.setCachedBundle(content, bundle, filePath, frontmatter),
        { "mdx.file_path": filePath ?? "inline" },
      );

      return bundle;
    } catch (error) {
      throw wrapWithContext(error, "MDX compilation failed", { filePath });
    }
  }
}
