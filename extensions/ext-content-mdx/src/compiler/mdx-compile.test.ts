import { assertEquals, assertExists, assertRejects } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { compileMdx } from "./mdx-compile.ts";
import { compileMarkdown } from "./markdown-compile.ts";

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

  it("renders exported literals while retaining them as frontmatter", async () => {
    const { text, frontmatter } = await compileAndRender([
      'export const title = "Page";',
      "export const count = 42;",
      "export const published = true;",
      "export const draft = false;",
      "export const category = null;",
      "",
      "<p>{title}/{count}/{String(published)}/{String(draft)}/{String(category)}</p>",
    ].join("\n"));

    assertEquals(text, "Page/42/true/false/null");
    assertEquals(frontmatter, {
      title: "Page",
      count: 42,
      published: true,
      draft: false,
      category: null,
    });
  });

  for (const outputFormat of ["program", "function-body"] as const) {
    it(`keeps authored headings separate from generated headings in ${outputFormat}`, async () => {
      const result = await compileMdx({
        mode: "production",
        projectDir: "/tmp",
        content:
          'export const headings = "Overview";\nexport const _headings1 = "Local";\n\n# {frontmatter.headings}\n\n<p>{headings}/{_headings1}</p>',
        outputFormat,
      });
      const runtime = await import(dataUrl(FAKE_JSX_RUNTIME));
      const mod = outputFormat === "function-body"
        ? new Function(result.compiledCode)({ ...runtime, baseUrl: "file:///tmp/" })
        : await import(dataUrl(result.compiledCode.replace(
          /(["'])react\/jsx-runtime\1/,
          JSON.stringify(dataUrl(FAKE_JSX_RUNTIME)),
        )));
      assertEquals(collectText(mod.default({})), "Overview\nOverview/Local");
      assertEquals(result.frontmatter, { headings: "Overview", _headings1: "Local" });
      assertEquals(mod.headings, result.headings);
    });
  }

  it("extracts Markdown metadata after inline HTML and a closed fence", async () => {
    const result = await compileMarkdown({
      mode: "production",
      projectDir: "/tmp",
      content: 'Paragraph\n<x>\n```\n\n```\n\nexport const title = "Page";',
    });
    assertEquals(result.frontmatter, { title: "Page" });
    assertEquals(result.rawHtml?.includes("export const title"), false);
  });

  it("keeps metadata bindings local in both output formats", async () => {
    const result = await compileMdx({
      mode: "production",
      projectDir: "/tmp",
      content: "export const count = 42;\n\n<p>{count}</p>",
      outputFormat: "function-body",
    });
    const runtime = await import(dataUrl(FAKE_JSX_RUNTIME));
    const mod = new Function(result.compiledCode)({ ...runtime, baseUrl: "file:///tmp/" });
    assertEquals(collectText(mod.default({})), "42");
    assertEquals("count" in mod, false);
    const program = await compileAndRender("export const count = 42;\n\n<p>{count}</p>");
    assertEquals(program.code.includes("export const count"), false);
    assertEquals(program.text, "42");
  });

  it("keeps local declarations after metadata in the same module", async () => {
    const { text, frontmatter, code } = await compileAndRender([
      'import React from "react";',
      'export const title = "Page";',
      "const answer = 42;",
      "",
      "# {answer}",
    ].join("\n"));

    assertEquals(text, "42");
    assertEquals(frontmatter, { title: "Page" });
    assertEquals(code.includes("export const answer"), false);
  });

  it("keeps a local declaration between metadata exports out of the page text", async () => {
    const { text, frontmatter } = await compileAndRender([
      'export const title = "Page";',
      "const label = title.toUpperCase();",
      "export const count = 42;",
      "",
      "<p>{label} {count}</p>",
    ].join("\r\n"));

    assertEquals(text, "PAGE 42");
    assertEquals(frontmatter, { title: "Page", count: 42 });
  });

  it("keeps local bindings available to the following module export", async () => {
    const { text, frontmatter } = await compileAndRender([
      'export const title = "Page";',
      "const label = title.toUpperCase();",
      "export function heading() { return label; }",
      "",
      "# {heading()}",
    ].join("\n"));

    assertEquals(text, "PAGE");
    assertEquals(frontmatter, { title: "Page" });
  });

  it("leaves declarations after a blank line as Markdown", async () => {
    const { text } = await compileAndRender('export const title = "Page";\n\nconst answer = 42;');
    assertEquals(text, "const answer = 42;");
  });

  it("renders Markdown immediately following a literal export", async () => {
    for (const ending of [";", ""]) {
      for (const following of ["# {title}", "Text {title}", "<p>{title}</p>"]) {
        const { text, frontmatter } = await compileAndRender(
          'export const title = "Page"' + ending + "\n" + following,
        );
        assertEquals(text, following.startsWith("Text") ? "Text Page" : "Page");
        assertEquals(frontmatter, { title: "Page" });
      }
    }
  });

  it("separates a literal declaration from preceding Markdown", async () => {
    const { text, frontmatter } = await compileAndRender(
      'Text\nexport const title = "Page";\n\n# {title}',
    );
    assertEquals(text, "Text\n\nPage");
    assertEquals(frontmatter, { title: "Page" });
  });

  it("keeps the immediate heading on its authored line in Studio", async () => {
    const result = await compileMdx({
      mode: "production",
      projectDir: "/tmp",
      content: 'export const title = "Page";\n# Heading',
      filePath: "/tmp/page.mdx",
      studioEmbed: true,
      preserveImports: true,
    });
    assertEquals(result.compiledCode.includes('"data-node-line": "2"'), true);
  });

  it("reports authored Studio positions across metadata separators and local declarations", async () => {
    const content =
      'Text\nexport const title = "Page";\nconst answer = 42;\n\n# {answer}\n\n<p>{title}</p>';
    const result = await compileMdx({
      mode: "production",
      projectDir: "/tmp",
      content,
      filePath: "/tmp/page.mdx",
      studioEmbed: true,
      preserveImports: true,
    });
    const code = result.compiledCode.replace(
      /(["'])react\/jsx-runtime\1/,
      JSON.stringify(dataUrl(FAKE_JSX_RUNTIME)),
    );
    const mod = await import(dataUrl(code));
    const nodes: Array<Record<string, unknown>> = [];
    function collect(node: unknown): void {
      if (typeof node !== "object" || node === null) return;
      if (Array.isArray(node)) {
        node.forEach(collect);
        return;
      }
      if (!("props" in node) || !("type" in node)) return;
      const element = node as { type: unknown; props: Record<string, unknown> };
      if (typeof element.type === "function") {
        collect(element.type(element.props));
        return;
      }
      if (element.props["data-node-line"]) nodes.push(element.props);
      collect(element.props.children);
    }
    collect(mod.default({}));
    assertEquals(
      nodes.map((
        props,
      ) => [props["data-node-name"], props["data-node-line"], props["data-node-column"]]),
      [["p", "1", "0"], ["h1", "5", "0"], ["p", "7", "0"]],
    );
  });

  for (
    const html of [
      "<pre>\n```\n</pre>",
      "<!--\n~~~\n-->",
      "<script>\n```\n</script>",
      "<div>\n```\n</div>",
    ]
  ) {
    it(`extracts Markdown metadata after HTML containing fence markers: ${html}`, async () => {
      const result = await compileMarkdown({
        mode: "production",
        projectDir: "/tmp",
        content: `${html}\n\nexport const title = "Page";\n# Heading`,
      });
      assertEquals(result.frontmatter, { title: "Page" });
      assertEquals(result.rawHtml?.includes("export const title"), false);
    });
  }

  it("preserves fenced examples inside MDX JSX blocks", async () => {
    const { text, frontmatter } = await compileAndRender(
      '<div>\n```text\nexport const sample = "Example";\n```\n</div>\n\nexport const title = "Page";\n\n# {title}',
    );
    assertEquals(frontmatter, { title: "Page" });
    assertEquals(text.includes('export const sample = "Example";'), true);
  });

  it("strips Markdown metadata while preserving fenced examples", async () => {
    const result = await compileMarkdown({
      mode: "production",
      projectDir: "/tmp",
      content:
        'export const title = "Page";\n# Heading\n\n```text\nexport const sample = "Example";\n```',
    });
    assertEquals(result.rawHtml?.includes("export const title"), false);
    assertEquals(result.rawHtml?.includes("export const sample"), true);
    assertEquals(result.frontmatter, { title: "Page" });
  });

  it("renders metadata bindings after nested list code examples", async () => {
    const example = '100. ```text\n     export const sample = "Example";\n     ```';
    const declaration = 'export const title = "Page";';
    const { text, frontmatter } = await compileAndRender(
      `${example}\n\n${declaration}\n\n<p>{title}</p>`,
    );
    assertEquals(text.includes('export const sample = "Example";'), true);
    assertEquals(text.endsWith("Page"), true);
    assertEquals(frontmatter, { title: "Page" });
    const markdown = await compileMarkdown({
      mode: "production",
      projectDir: "/tmp",
      content: `${example}\n\n${declaration}\n\n# Heading`,
    });
    assertEquals(markdown.frontmatter, { title: "Page" });
    assertEquals(markdown.rawHtml?.includes("export const title"), false);
    assertEquals(markdown.rawHtml?.includes("export const sample"), true);
  });

  it("renders export declarations in code fences intact", async () => {
    const sample = 'export const title = "Example";';
    const { text } = await compileAndRender("```js\n" + sample + "\n```");

    assertEquals(text, sample + "\n");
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

describe("compileMdx code fences", () => {
  it("preserves a large HTML sample without token expansion", async () => {
    const sample = "<script ".repeat(6000);
    const { code, text } = await compileAndRender("```html\n" + sample + "\n```");
    assertEquals(text, sample + "\n");
    assertEquals(code.includes("no-highlight"), true);
    assertEquals(code.length < sample.length * 2, true);
  });
});

describe("compileMdx source bounds", () => {
  it("preserves source at the character boundary", async () => {
    const source = "x".repeat(262144);
    const { text } = await compileAndRender(source);
    assertEquals(text, source);
  });

  it("refuses dense trees even when source fits the character boundary", async () => {
    await assertRejects(
      () =>
        compileMdx({ mode: "production", projectDir: "/project", content: "`a` ".repeat(15000) }),
      Error,
      "MDX document exceeds 25000 nodes",
    );
  });

  it("refuses source past the character boundary before parsing", async () => {
    await assertRejects(
      () => compileMdx({ mode: "production", projectDir: "/project", content: "x".repeat(262145) }),
      Error,
      "MDX source exceeds 262144 characters",
    );
  });
});

describe("compileMdx reference pages", () => {
  it("preserves a 200 KB reference page with links and inline code", async () => {
    const paragraph =
      "Read the [guide](https://example.org/guide) and use `example` for details.\n\n";
    const content = paragraph.repeat(Math.ceil(200000 / paragraph.length));
    const result = await compileMdx({ mode: "production", projectDir: "/project", content });
    assertEquals(result.compiledCode.includes("example.org/guide"), true);
  });

  it("preserves a 1500-row four-column reference table", async () => {
    const content = "| A | B | C | D |\n| - | - | - | - |\n" +
      "| one | two | three | four |\n".repeat(1500);
    const result = await compileMdx({ mode: "production", projectDir: "/project", content });
    assertEquals(result.compiledCode.includes("three"), true);
  });
});
