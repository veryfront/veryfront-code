import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { isExpectedApplicationError } from "#veryfront/observability/application-errors.ts";
import { runInBackground } from "#veryfront/transforms/mdx/compiler/content-limit.ts";
import { MDXCompiler } from "./mdx.ts";
import type { MDXCacheAdapter, MDXCompilationResult } from "#veryfront/transforms/mdx/index.ts";
import { MDXCacheAdapter as RealMDXCacheAdapter } from "#veryfront/transforms/mdx/mdx-cache-adapter.ts";
import { registerExtMdx } from "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import {
  InMemoryBundleManifestStore,
  setBundleManifestStore,
} from "#veryfront/utils/bundle-manifest.ts";

const COMPILED_CODE = "export default function MDXContent() { return null; }";

function makeResult(compiledCode = COMPILED_CODE): MDXCompilationResult {
  return {
    compiledCode,
    frontmatter: {},
    headings: [],
    nodeMap: new Map(),
  };
}

async function sha256Hex(content: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function makeMissAdapter(
  onSetCachedBundle?: () => void,
): MDXCacheAdapter {
  return {
    computeHash: sha256Hex,
    getCachedBundle: (_content: string, _fm?: Record<string, unknown>, _fp?: string) =>
      Promise.resolve(undefined),
    setCachedBundle: (_content: string, _bundle: MDXCompilationResult, _fp?: string) => {
      onSetCachedBundle?.();
      return Promise.resolve();
    },
    invalidateBundle: (_content: string) => Promise.resolve(),
    invalidateSource: (_source: string) => Promise.resolve(0),
    clearAll: () => Promise.resolve(),
    getStats: () => Promise.resolve({ totalBundles: 0, totalSize: 0 }),
  } as unknown as MDXCacheAdapter;
}

describe("rendering/orchestrator/MDXCompiler singleflight", () => {
  beforeEach(() => {
    setBundleManifestStore(new InMemoryBundleManifestStore());
  });

  afterEach(async () => {
    // Drop the stubbed ContentProcessor so it cannot leak into other test
    // files that share this worker process.
    const { unregister } = await import("#veryfront/extensions/contracts.ts");
    unregister("ContentProcessor");
  });

  it("refuses long frontmatter in the background before it is hashed", async () => {
    const adapter = makeMissAdapter();
    let isHashed = false;
    adapter.getCachedBundle = () => {
      isHashed = true;
      return Promise.resolve(undefined);
    };
    const compiler = new MDXCompiler({
      projectDir: "/project",
      mode: "production",
      mdxCacheAdapter: adapter,
    });
    const text = "x".repeat(10_000);
    const frontmatter = { list: Array(100).fill(text) };
    for (const content of ["# Layout", "export const list = null\n\n# Layout"]) {
      await assertRejects(
        () => runInBackground(() => compiler.compileMDX(content, frontmatter, "layout.mdx")),
        RangeError,
        "too long",
      );
    }
    assertEquals(isHashed, false);
  });

  for (
    const content of [
      "hello <Unclosed>",
      "<Unclosed>",
      "---\ntitle: [broken\n---\n# Layout",
      "export const title = ;",
    ]
  ) {
    it(`keeps the wrapped layout syntax failure out of reporting for ${content.split("\n")[0]}`, async () => {
      await registerExtMdx();
      const compiler = new MDXCompiler({
        projectDir: "/project",
        mode: "production",
        mdxCacheAdapter: makeMissAdapter(),
      });
      const failure = await assertRejects(
        () => compiler.compileMDX(content, { isLayout: true }, "/project/layout.mdx"),
        Error,
        "MDX compilation failed",
      );
      assertEquals(isExpectedApplicationError(failure), true);
    });
  }

  it("reports cache failures even with parser-like metadata", async () => {
    await registerExtMdx();
    const compiler = new MDXCompiler({
      projectDir: "/project",
      mode: "production",
      mdxCacheAdapter: makeMissAdapter(() => {
        throw Object.assign(new Error("Cache write failed"), {
          source: "mdast-util-mdx-jsx",
          ruleId: "end-tag-mismatch",
        });
      }),
    });
    const failure = await assertRejects(
      () => compiler.compileMDX("# Layout", { isLayout: true }, "/project/layout.mdx"),
      Error,
      "Cache write failed",
    );
    assertEquals(isExpectedApplicationError(failure), false);
  });

  describe("concurrent compilations of the same content", () => {
    it("invokes compileAndCache exactly once and both callers receive the result", async () => {
      let setCacheCount = 0;
      let resolveCompile!: (r: MDXCompilationResult) => void;
      const compileGate = new Promise<MDXCompilationResult>((resolve) => {
        resolveCompile = resolve;
      });

      const { register: registerContract } = await import(
        "#veryfront/extensions/contracts.ts"
      );
      registerContract("ContentProcessor", {
        compileMdx: (_opts: Record<string, unknown>) => compileGate,
      });

      const adapter = makeMissAdapter(() => {
        setCacheCount++;
      });

      // Hold both callers at computeHash until BOTH have arrived, so they
      // reach the singleflight map while the compile is still in flight.
      // Without this the test races: under load the first caller can finish
      // its whole compile before the second reaches the flight map, and the
      // second then compiles again legitimately.
      let hashCalls = 0;
      let releaseHashes!: () => void;
      const bothHashing = new Promise<void>((resolve) => {
        releaseHashes = resolve;
      });
      adapter.computeHash = async (_content: string) => {
        hashCalls++;
        if (hashCalls >= 2) releaseHashes();
        await bothHashing;
        // A fixed hash, NOT sha256Hex: real crypto.subtle work runs on a
        // thread pool with unbounded latency, so under CI load one caller
        // could still finish its whole compile before the other left this
        // function — re-introducing the race the gate above exists to close.
        // After this synchronous return both callers reach the flight map
        // within their own microtask, before the test's macrotask resolves
        // the compile.
        return "fixed-concurrent-test-hash";
      };

      const compiler = new MDXCompiler({
        projectDir: "/project",
        mode: "production",
        mdxCacheAdapter: adapter,
      });

      const content = "# Concurrent Test";
      const p1 = compiler.compileMDX(content, {}, "test.mdx");
      const p2 = compiler.compileMDX(content, {}, "test.mdx");

      // Both callers are now past computeHash; drain a macrotask so both
      // enter compileFlight.do() before the compile resolves.
      await bothHashing;
      await new Promise((resolve) => setTimeout(resolve, 0));
      resolveCompile(makeResult());
      const [r1, r2] = await Promise.all([p1, p2]);

      assertEquals(r1.compiledCode, COMPILED_CODE);
      assertEquals(r2.compiledCode, COMPILED_CODE);
      assertEquals(r1.sourcePath, "/project/test.mdx");
      assertEquals(r2.sourcePath, "/project/test.mdx");
      // setCachedBundle called once proves compileAndCache ran once
      assertEquals(setCacheCount, 1);
    });

    it("does not coalesce identical content compiled from different file paths", async () => {
      let setCacheCount = 0;
      let resolveCompile!: (r: MDXCompilationResult) => void;
      const compileGate = new Promise<MDXCompilationResult>((resolve) => {
        resolveCompile = resolve;
      });

      const { register: registerContract } = await import(
        "#veryfront/extensions/contracts.ts"
      );
      registerContract("ContentProcessor", {
        compileMdx: (_opts: Record<string, unknown>) => compileGate,
      });

      const adapter = makeMissAdapter(() => {
        setCacheCount++;
      });

      const compiler = new MDXCompiler({
        projectDir: "/project",
        mode: "production",
        mdxCacheAdapter: adapter,
      });

      // Same source in two locations: relative imports resolve differently,
      // so the compiles must NOT share an in-flight promise.
      const content = "# Same Source";
      const p1 = compiler.compileMDX(content, {}, "docs/a/page.mdx");
      const p2 = compiler.compileMDX(content, {}, "docs/b/page.mdx");

      resolveCompile(makeResult());
      await Promise.all([p1, p2]);

      assertEquals(setCacheCount, 2);
    });
  });

  describe("after a failed compile, a retry recompiles", () => {
    it("cleans up the in-flight entry on failure so the next call re-runs", async () => {
      let attempt = 0;

      const { register: registerContract } = await import(
        "#veryfront/extensions/contracts.ts"
      );
      registerContract("ContentProcessor", {
        compileMdx: async (): Promise<MDXCompilationResult> => {
          attempt++;
          if (attempt === 1) {
            throw new Error("compile failed");
          }
          return makeResult("retry-result");
        },
      });

      const compiler = new MDXCompiler({
        projectDir: "/project",
        mode: "production",
        mdxCacheAdapter: makeMissAdapter(),
      });

      const content = "# Retry Test";

      await assertRejects(
        () => compiler.compileMDX(content, {}, "retry.mdx"),
        Error,
        "MDX compilation failed",
      );

      const result = await compiler.compileMDX(content, {}, "retry.mdx");
      assertEquals(result.compiledCode, "retry-result");
      assertEquals(attempt, 2);
    });
  });

  describe("a cached bundle short-circuits compilation", () => {
    it("returns the cached bundle without compiling or re-caching", async () => {
      let setCacheCount = 0;

      const { register: registerContract } = await import(
        "#veryfront/extensions/contracts.ts"
      );
      registerContract("ContentProcessor", {
        compileMdx: (): Promise<MDXCompilationResult> => {
          throw new Error("compileMdx must not run on a bundle cache hit");
        },
      });

      const adapter = makeMissAdapter(() => {
        setCacheCount++;
      });
      adapter.getCachedBundle = (
        _content: string,
        _fm?: Record<string, unknown>,
        _fp?: string,
      ) => Promise.resolve(makeResult("cached-code"));

      const compiler = new MDXCompiler({
        projectDir: "/project",
        mode: "production",
        mdxCacheAdapter: adapter,
      });

      const result = await compiler.compileMDX("# Cached", {}, "cached.mdx");

      assertEquals(result.compiledCode, "cached-code", "a bundle cache hit is returned verbatim");
      assertEquals(
        result.sourcePath,
        "/project/cached.mdx",
        "cached bundles retain their source identity",
      );
      assertEquals(setCacheCount, 0, "a cache hit must not rewrite the bundle cache");
    });
  });

  describe("different source content compiles independently", () => {
    it("two distinct content strings each invoke compileAndCache once", async () => {
      let compileCount = 0;

      const { register: registerContract } = await import(
        "#veryfront/extensions/contracts.ts"
      );
      registerContract("ContentProcessor", {
        compileMdx: async (opts: Record<string, unknown>): Promise<MDXCompilationResult> => {
          compileCount++;
          return makeResult(`compiled:${opts["content"]}`);
        },
      });

      const compiler = new MDXCompiler({
        projectDir: "/project",
        mode: "production",
        mdxCacheAdapter: makeMissAdapter(),
      });

      const [r1, r2] = await Promise.all([
        compiler.compileMDX("# Page A", {}, "a.mdx"),
        compiler.compileMDX("# Page B", {}, "b.mdx"),
      ]);

      assertEquals(r1.compiledCode, "compiled:# Page A");
      assertEquals(r2.compiledCode, "compiled:# Page B");
      assertEquals(compileCount, 2);
    });
  });

  describe("seeded frontmatter is part of the compile identity", () => {
    // Elements become plain objects, so rendering needs no React.
    const FAKE_JSX_RUNTIME = [
      "export const Fragment = Symbol.for('fragment');",
      "export function jsx(type, props) { return { type, props }; }",
      "export const jsxs = jsx;",
    ].join("\n");
    const NO_PROVIDER = "export const useMDXComponents = () => ({});";

    function collectText(node: unknown): string {
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(collectText).join("");
      if (node && typeof node === "object" && "props" in node) {
        const { type, props } = node as { type: unknown; props: Record<string, unknown> };
        if (typeof type === "function") return collectText(type(props));
        return collectText(props.children);
      }
      return "";
    }

    // Base64 data URLs load as modules under both Deno and Bun; Bun returns
    // a plain `data:text/javascript,` import as a string.
    function dataUrl(source: string): string {
      let binary = "";
      for (const byte of new TextEncoder().encode(source)) binary += String.fromCharCode(byte);
      return `data:text/javascript;base64,${btoa(binary)}`;
    }

    async function render(compiledCode: string): Promise<string> {
      const code = compiledCode.replace(
        /(["'])react\/jsx-runtime\1/,
        JSON.stringify(dataUrl(FAKE_JSX_RUNTIME)),
      ).replace(/(["'])veryfront\/mdx\1/, JSON.stringify(dataUrl(NO_PROVIDER)));
      const mod = await import(dataUrl(code));
      return collectText(mod.default({}));
    }

    function realAdapter(): RealMDXCacheAdapter {
      return new RealMDXCacheAdapter({
        config: { cache: { bundleManifest: { enabled: true, type: "memory", ttl: 60000 } } },
        mode: "production",
      });
    }

    it("renders the second frontmatter after a compile with the first is cached", async () => {
      await registerExtMdx();
      const compiler = new MDXCompiler({
        projectDir: "/project",
        mode: "production",
        mdxCacheAdapter: realAdapter(),
      });
      const content = "# {frontmatter.title}\n";

      const first = await compiler.compileMDX(content, { title: "A" });
      const second = await compiler.compileMDX(content, { title: "B" });

      assertEquals(await render(first.compiledCode), "A");
      assertEquals(await render(second.compiledCode), "B");
    });

    it("does not share an in-flight compile across different frontmatter", async () => {
      const seen: unknown[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { register: registerContract } = await import(
        "#veryfront/extensions/contracts.ts"
      );
      registerContract("ContentProcessor", {
        compileMdx: async (opts: Record<string, unknown>): Promise<MDXCompilationResult> => {
          seen.push(opts["frontmatter"]);
          await gate;
          return makeResult(`compiled:${JSON.stringify(opts["frontmatter"])}`);
        },
      });
      const compiler = new MDXCompiler({
        projectDir: "/project",
        mode: "production",
        mdxCacheAdapter: realAdapter(),
      });

      const pending = Promise.all([
        compiler.compileMDX("# {frontmatter.title}", { title: "A" }, "page.mdx"),
        compiler.compileMDX("# {frontmatter.title}", { title: "B" }, "page.mdx"),
      ]);
      // Wait until both compiles start, or give up so a coalesced flight
      // fails the assertion below instead of hanging.
      for (let attempt = 0; attempt < 100 && seen.length < 2; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      release();
      const [a, b] = await pending;

      assertEquals(seen.length, 2);
      assertEquals(a.compiledCode, 'compiled:{"title":"A"}');
      assertEquals(b.compiledCode, 'compiled:{"title":"B"}');
    });
  });
});
