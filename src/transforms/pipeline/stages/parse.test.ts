import "#veryfront/schemas/_test-setup.ts";
import "../../mdx/compiler/__tests__/content-processor-setup.ts";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parsePlugin } from "./parse.ts";
import { resolveImportsPlugin } from "./resolve-imports.ts";
import { parseImports } from "../../esm/lexer.ts";
import { TransformStage } from "../types.ts";
import type { TransformContext, TransformTarget } from "../types.ts";
import { isMDX } from "../context.ts";

const MDX_SOURCE = `import { Button } from "@/components/Button";\n\n# Hello\n\n<Button />\n`;

function createMdxContext(target: TransformTarget): TransformContext {
  return {
    code: MDX_SOURCE,
    originalSource: MDX_SOURCE,
    filePath: "/project/pages/post.mdx",
    projectDir: "/project",
    projectId: "test",
    target,
    dev: false,
    contentHash: "hash-a",
    moduleServerUrl: "http://localhost:3001",
    jsxImportSource: "react",
    timing: new Map(),
    debug: false,
    metadata: new Map(),
    reactVersion: "19.1.1",
  } as TransformContext;
}

describe("transforms/pipeline/stages/parse", () => {
  describe("parsePlugin metadata", () => {
    it("has name 'parse-mdx'", () => {
      assertEquals(parsePlugin.name, "parse-mdx");
    });

    it("runs at PARSE stage", () => {
      assertEquals(parsePlugin.stage, TransformStage.PARSE);
    });

    it("has a transform function", () => {
      assertExists(parsePlugin.transform);
      assertEquals(typeof parsePlugin.transform, "function");
    });

    it("has condition set to isMDX", () => {
      assertEquals(parsePlugin.condition, isMDX);
    });
  });

  describe("parsePlugin transform", () => {
    it("preserves browser project imports for the shared resolver with a module server", async () => {
      const result = await parsePlugin.transform(createMdxContext("browser"));
      assertStringIncludes(result, `"@/components/Button"`);
      assertEquals(result.includes("http://localhost:3001"), false);
    });

    it("uses the same pinned project module URLs as TSX with a module server", async () => {
      for (
        const specifier of [
          "@/lib/counter",
          "@/lib/counter.tsx",
          "../lib/counter",
          "../lib/counter.tsx",
        ]
      ) {
        const source = `import { Counter } from "${specifier}";`;
        const mdx = createMdxContext("browser");
        mdx.moduleServerUrl = "/_vf_modules";
        mdx.dependencyPinningCacheKey = "on:mdx-test";
        mdx.code = `${source}\n\n<Counter />`;
        const compiled = await parsePlugin.transform(mdx);
        const browser = await resolveImportsPlugin.transform({ ...mdx, code: compiled });
        const tsx = await resolveImportsPlugin.transform({
          ...mdx,
          filePath: "/project/pages/post.tsx",
          code: source,
        });
        const projectUrl: string | undefined = (await parseImports(tsx)).find((entry) =>
          entry.n?.startsWith("/_vf_modules/_pins/")
        )?.n;
        assertExists(projectUrl);
        assertStringIncludes(browser, `"${projectUrl}"`, specifier);
      }
    });

    it("compiles SSR MDX with the server target", async () => {
      const result = await parsePlugin.transform(createMdxContext("ssr"));
      assertStringIncludes(
        result,
        `"@/components/Button"`,
        "SSR MDX compile must use the server target, which leaves @/ specifiers for the SSR resolver",
      );
      assertEquals(
        result.includes("http://localhost:3001"),
        false,
        "module-server URLs must not be baked into SSR output",
      );
    });
  });
});
