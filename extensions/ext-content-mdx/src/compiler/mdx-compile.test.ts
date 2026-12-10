import { assertEquals, assertExists } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { compileMdx } from "./mdx-compile.ts";

/** Minimal JSX runtime: elements become plain objects so tests need no React. */
const FAKE_JSX_RUNTIME = [
  "export const Fragment = Symbol.for('fragment');",
  "export function jsx(type, props) { return { type, props }; }",
  "export const jsxs = jsx;",
].join("\n");

function dataUrl(source: string): string {
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

function collectText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (typeof node === "object" && "props" in node) {
    const { type, props } = node as { type: unknown; props: Record<string, unknown> };
    if (typeof type === "function") return collectText(type(props));
    return collectText(props.children);
  }
  return "";
}

async function compileAndRender(
  content: string,
): Promise<{ code: string; text: string; frontmatter: Record<string, unknown> }> {
  const result = await compileMdx({
    mode: "production",
    projectDir: "/tmp",
    content,
    preserveImports: true,
  });
  const code = result.compiledCode.replace(
    /(["'])react\/jsx-runtime\1/,
    JSON.stringify(dataUrl(FAKE_JSX_RUNTIME)),
  );
  const mod = await import(dataUrl(code));
  return { code, text: collectText(mod.default({})), frontmatter: result.frontmatter };
}

describe("compileMdx frontmatter binding", () => {
  it("resolves frontmatter.title in the page body", async () => {
    const { text } = await compileAndRender(
      '---\ntitle: "Questions"\ndescription: "Answers."\n---\n\n# {frontmatter.title}\n',
    );
    assertEquals(text, "Questions");
  });

  it("includes primitive export constants in the body binding", async () => {
    const { text } = await compileAndRender(
      '---\ntitle: "Questions"\n---\n\nexport const subtitle = "More"\n\n{`${frontmatter.title}/${frontmatter.subtitle}`}\n',
    );
    assertEquals(text, "Questions/More");
  });

  it("binds an empty object when the page has no frontmatter", async () => {
    const { text } = await compileAndRender("{JSON.stringify(frontmatter)}\n");
    assertEquals(text, "{}");
  });

  it("keeps an authored frontmatter export without a duplicate declaration", async () => {
    const result = await compileMdx({
      mode: "production",
      projectDir: "/tmp",
      content: 'export const frontmatter = { layout: "x" }\n\n# {frontmatter.layout}\n',
      preserveImports: true,
    });
    assertEquals(result.compiledCode.match(/const frontmatter\b/g)?.length, 1);
    assertEquals(result.frontmatterBinding, "exported");
    const { text } = await compileAndRender(
      'export const frontmatter = { layout: "x" }\n\n# {frontmatter.layout}\n',
    );
    assertEquals(text, "x");
  });

  it("does not add frontmatter to the module exports", async () => {
    const result = await compileMdx({
      mode: "production",
      projectDir: "/tmp",
      content: '---\ntitle: "Questions"\n---\n\n# {frontmatter.title}\n',
      preserveImports: true,
    });
    const code = result.compiledCode.replace(
      /(["'])react\/jsx-runtime\1/,
      JSON.stringify(dataUrl(FAKE_JSX_RUNTIME)),
    );
    const mod = await import(dataUrl(code));
    assertEquals("frontmatter" in mod, false);
    assertEquals(result.frontmatterBinding, "local");
    assertExists(mod.default);
    assertEquals(result.frontmatter, { title: "Questions" });
  });

  it("binds frontmatter for function-body output", async () => {
    const result = await compileMdx({
      mode: "production",
      projectDir: "/tmp",
      content: '---\ntitle: "Questions"\n---\n\n# {frontmatter.title}\n',
      outputFormat: "function-body",
    });
    assertEquals(
      result.compiledCode.trimStart().startsWith('"use strict"'),
      true,
      "the binding must not displace the strict-mode directive",
    );
    const runtime = await import(dataUrl(FAKE_JSX_RUNTIME));
    const evaluate = new Function(result.compiledCode);
    const mod = evaluate({ ...runtime, baseUrl: "file:///tmp/" });
    assertEquals(collectText(mod.default({})), "Questions");
  });
});
