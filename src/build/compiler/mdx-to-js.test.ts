import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import type { ContentCompileOptions } from "#veryfront/extensions/content/index.ts";
import type { TransformOptions } from "#veryfront/extensions/bundler/index.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import * as esbuild from "veryfront/extensions/bundler";
import { registerExtMdx } from "../../transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import { compileMDXToJS } from "./mdx-to-js.ts";

Deno.test("standalone MDX compilation preserves imports whose bindings it does not collect", async () => {
  const contracts = ["ContentProcessor", "Bundler"];
  const previous = contracts.map((name) => tryResolve(name));
  const namedImport = 'import {\n  Chart\n} from "./chart.tsx";';
  let processorContent = "";
  try {
    for (const name of contracts) unregister(name);
    register("ContentProcessor", {
      compileMdx(options: ContentCompileOptions) {
        processorContent = options.content;
        return Promise.resolve({
          compiledCode: `${namedImport}\nexport default function MDXContent() {}`,
          frontmatter: {},
          globals: {},
        });
      },
    });
    register("Bundler", {
      transform(options: TransformOptions) {
        return Promise.resolve({ code: options.code, warnings: [] });
      },
    });
    const result = await compileMDXToJS(
      "/project/page.mdx",
      `import Header from "./header.tsx";\n${namedImport}\n\n<Header /><Chart />`,
      { projectDir: "/project", mode: "production", adapter: {} as RuntimeAdapter },
    );
    assertStringIncludes(processorContent, namedImport);
    assertEquals(processorContent.includes('import Header from "./header.tsx"'), false);
    assertStringIncludes(result.code, namedImport);
    assertStringIncludes(result.code, "const Header =");
  } finally {
    for (const [index, name] of contracts.entries()) {
      unregister(name);
      if (previous[index] !== undefined) register(name, previous[index]);
    }
  }
});

Deno.test("standalone MDX compilation exports the processor's frontmatter binding once", async () => {
  const contracts = ["ContentProcessor", "Bundler"];
  const previous = contracts.map((name) => tryResolve(name));
  let seededFrontmatter: Record<string, unknown> | undefined;
  try {
    for (const name of contracts) unregister(name);
    register("ContentProcessor", {
      compileMdx(options: ContentCompileOptions) {
        seededFrontmatter = options.frontmatter;
        return Promise.resolve({
          compiledCode: `const frontmatter = ${
            JSON.stringify(options.frontmatter)
          };\nexport default function MDXContent() { return frontmatter.title; }`,
          frontmatter: options.frontmatter ?? {},
          globals: {},
          frontmatterBinding: "local" as const,
        });
      },
    });
    register("Bundler", {
      transform(options: TransformOptions) {
        return Promise.resolve({ code: options.code, warnings: [] });
      },
    });
    const result = await compileMDXToJS(
      "/project/page.mdx",
      '---\ntitle: "Questions"\n---\n\n# {frontmatter.title}\n',
      { projectDir: "/project", mode: "production", adapter: {} as RuntimeAdapter },
    );
    assertEquals(seededFrontmatter, { title: "Questions" });
    assertEquals(result.code.match(/const frontmatter\b/g)?.length, 1);
    assertStringIncludes(result.code, "export { frontmatter };");
    assertEquals(result.frontmatter, { title: "Questions" });
  } finally {
    for (const [index, name] of contracts.entries()) {
      unregister(name);
      if (previous[index] !== undefined) register(name, previous[index]);
    }
  }
});

Deno.test({
  name: "standalone MDX compilation with the real content processor declares frontmatter once",
  async fn() {
    const previous = tryResolve("ContentProcessor");
    try {
      await registerExtMdx();
      const result = await compileMDXToJS(
        "/project/faq.mdx",
        '---\ntitle: "Questions"\n---\n\n# {frontmatter.title}\n',
        { projectDir: "/project", mode: "production", adapter: {} as RuntimeAdapter },
      );
      // The real bundler rejects a second declaration of `frontmatter`, so
      // reaching this point shows the wrapper exports the compiled binding.
      assertStringIncludes(result.code, "frontmatter");
      assertEquals(result.frontmatter, { title: "Questions" });
    } finally {
      unregister("ContentProcessor");
      if (previous !== undefined) register("ContentProcessor", previous);
      await esbuild.stop();
    }
  },
});

/** Names listed in the module's `export { ... }` clauses. */
function exportClauseNames(code: string): string[] {
  return [...code.matchAll(/export\s*\{([^}]*)\}/g)].flatMap((match) =>
    (match[1] ?? "").split(",").map((entry) => entry.trim().split(/\s+as\s+/).pop() ?? "")
  );
}

Deno.test("standalone MDX compilation exports frontmatter when a template literal mentions an export", async () => {
  const previous = tryResolve("ContentProcessor");
  try {
    await registerExtMdx();
    const result = await compileMDXToJS(
      "/project/snippet.mdx",
      '---\ntitle: "Snippet"\n---\n\nexport const snippet = `\nexport const frontmatter = {}\n`\n\n# {frontmatter.title}\n',
      { projectDir: "/project", mode: "production", adapter: {} as RuntimeAdapter },
    );
    // The text inside the template literal is not an export, so the module
    // must still export the compiled `frontmatter` binding.
    assertEquals(exportClauseNames(result.code).includes("frontmatter"), true, result.code);
  } finally {
    unregister("ContentProcessor");
    if (previous !== undefined) register("ContentProcessor", previous);
    await esbuild.stop();
  }
});

Deno.test("standalone MDX compilation keeps 'export default' text inside the frontmatter", async () => {
  const previous = tryResolve("ContentProcessor");
  try {
    await registerExtMdx();
    const title = "Understanding export default declarations";
    const result = await compileMDXToJS(
      "/project/exports.mdx",
      `---\ntitle: "${title}"\n---\n\n# {frontmatter.title}\n`,
      { projectDir: "/project", mode: "production", adapter: {} as RuntimeAdapter },
    );
    // The returned frontmatter and the module's binding must agree.
    assertEquals(result.frontmatter.title, title);
    assertStringIncludes(result.code, JSON.stringify(title));
    assertEquals(exportClauseNames(result.code).includes("frontmatter"), true, result.code);
  } finally {
    unregister("ContentProcessor");
    if (previous !== undefined) register("ContentProcessor", previous);
    await esbuild.stop();
  }
});
