import { wrapWithContext } from "#veryfront/errors";
import { markProjectComponentDiagnostic } from "#veryfront/errors/tenant-classification.ts";
import { isMdxSyntaxError } from "#veryfront/transforms/mdx/compiler/mdx-compiler.ts";
import type { MdxBundle } from "#veryfront/types";
import type { MDXCacheAdapter } from "#veryfront/transforms/mdx/index.ts";
import {
  assertContentLimit,
  takeContentTurn,
} from "#veryfront/transforms/mdx/compiler/content-limit.ts";
import { SpanNames } from "#veryfront/observability";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { Singleflight } from "#veryfront/utils/singleflight.ts";
import { isAbsolute, join } from "#veryfront/compat/path";

export interface MDXCompilerConfig {
  projectDir: string;
  mode: "development" | "production";
  mdxCacheAdapter: MDXCacheAdapter;
  isLocalProject?: boolean;
  /** Enable node position injection for Studio Navigator */
  studioEmbed?: boolean;
}

type MDXCompileResult = MdxBundle & {
  headings?: Array<{ id: string; text: string; level: number }>;
  nodeMap?: Map<number, unknown>;
};

// The same source and compile options can share work across render contexts.
const compileFlight = new Singleflight<MDXCompileResult>();

export class MDXCompiler {
  constructor(private config: MDXCompilerConfig) {}

  compileMDX(
    content: string,
    frontmatter?: Record<string, unknown>,
    filePath?: string,
  ): Promise<MDXCompileResult> {
    const hosted = this.config.isLocalProject === false;
    // The compiler resolves imports against the source file. Identical MDX
    // can produce different imports at different paths or on a hosted adapter.
    const scope = JSON.stringify([this.config.projectDir, filePath, hosted]);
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
        await takeContentTurn();
        const cachedBundle = await withSpan(
          SpanNames.MDX_CACHE_GET,
          () => this.config.mdxCacheAdapter.getCachedBundle(content, frontmatter, filePath, scope),
          spanAttrs,
        );

        if (cachedBundle) return cachedBundle;

        const contentHash = await this.config.mdxCacheAdapter.computeHash(content, frontmatter);
        const flightKey = JSON.stringify([scope, this.config.mode, contentHash]);

        return compileFlight.do(
          flightKey,
          () => this.compileAndCache(content, frontmatter, filePath, hosted, scope),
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
    frontmatter: Record<string, unknown> | undefined,
    filePath: string | undefined,
    hosted: boolean,
    scope: string,
  ): Promise<MDXCompileResult> {
    const { compileServerContent } = await import(
      "#veryfront/transforms/mdx/compiler/server-content.ts"
    );

    let bundle: MDXCompileResult;
    try {
      bundle = (await compileServerContent(
        this.config.mode,
        this.config.projectDir,
        content,
        frontmatter,
        filePath,
        { hosted },
      )) as MDXCompileResult;
    } catch (error) {
      const wrapped = wrapWithContext(error, "MDX compilation failed", { filePath });
      if (isMdxSyntaxError(error)) markProjectComponentDiagnostic(wrapped);
      throw wrapped;
    }

    try {
      await withSpan(
        SpanNames.MDX_CACHE_SET,
        () =>
          this.config.mdxCacheAdapter.setCachedBundle(
            content,
            bundle,
            filePath,
            frontmatter,
            scope,
          ),
        { "mdx.file_path": filePath ?? "inline" },
      );

      return bundle;
    } catch (error) {
      throw wrapWithContext(error, "MDX compilation failed", { filePath });
    }
  }
}
