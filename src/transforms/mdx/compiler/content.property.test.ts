import "#veryfront/schemas/_test-setup.ts";
import "./__tests__/content-processor-setup.ts";
import { Buffer } from "node:buffer";
import fc from "npm:fast-check@4.11.1";
import { type DefaultTreeAdapterMap, parseFragment } from "npm:parse5@8.1.1";
import { type ComponentType, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { compileContent } from "./index.ts";

/**
 * Valid subset: ATX headings, plain/escaped paragraphs, tight unordered lists,
 * HTTPS links, unlabelled fenced code, and scalar YAML frontmatter. Tokens include
 * combining Unicode and astral characters. No raw HTML, plugins, or providers.
 * MDX alone adds JSX with literal expressions and frontmatter bindings.
 * Whitespace collapses outside pre; code text, element nesting and href survive.
 * Slug IDs, highlighting spans and the Markdown wrapper are presentation only.
 */
const word = fc.array(
  fc.constantFrom("a", "Z", "9", "é", "e\u0301", "日本", "🙂", "العربية"),
  { minLength: 1, maxLength: 6 },
).map((parts) => parts.join(""));
const document = fc.record({
  title: word,
  words: fc.array(word, { minLength: 2, maxLength: 4 }),
  items: fc.array(word, { minLength: 1, maxLength: 4 }),
  level: fc.integer({ min: 1, max: 6 }),
  count: fc.integer({ min: -10, max: 10 }),
  draft: fc.boolean(),
  gap: fc.constantFrom(" ", "  ", "\t"),
  eol: fc.constantFrom("\n", "\r\n"),
  marker: fc.constantFrom("-", "*", "+"),
});
type Document = typeof document extends fc.Arbitrary<infer Value> ? Value : never;
type Semantic = string | { tag: string; href?: string; children: Semantic[] };
const element = (tag: string, ...children: Semantic[]): Semantic => ({ tag, children });

function fixture(doc: Document, mdx: boolean) {
  const frontmatter = { title: doc.title, count: doc.count, draft: doc.draft };
  const paragraph = doc.words.join(doc.gap);
  const code = `${doc.title} <tag> & "quoted"\n  ${doc.words[0]} \\ $ \u0060 {literal}\n`;
  const source = [
    "---",
    `title: ${JSON.stringify(doc.title)}`,
    `count: ${doc.count}`,
    `draft: ${doc.draft}`,
    "---",
    "",
    `${"#".repeat(doc.level)} ${doc.title}`,
    "",
    `${paragraph} \\*literal\\* \\[brackets\\] &amp;`,
    "",
    ...doc.items.map((item) => `${doc.marker} ${item}`),
    "",
    `[${doc.title}](https://example.org/${doc.count})`,
    "",
    "~~~",
    code.trimEnd(),
    "~~~",
    ...(mdx
      ? [
        "",
        `<aside>{frontmatter.title}{": "}{${JSON.stringify(paragraph)}}{frontmatter.count}</aside>`,
      ]
      : []),
    "",
  ].join(doc.eol);
  const expected: Semantic[] = [
    element(`h${doc.level}`, doc.title),
    element("p", `${doc.words.join(" ")} *literal* [brackets] &`),
    element("ul", ...doc.items.map((item) => element("li", item))),
    element("p", { tag: "a", href: `https://example.org/${doc.count}`, children: [doc.title] }),
    element("pre", element("code", code)),
    ...(mdx ? [element("aside", `${doc.title}: ${doc.words.join(" ")}${doc.count}`)] : []),
  ];
  return { source, expected, frontmatter };
}

function normalize(node: DefaultTreeAdapterMap["node"], pre = false): Semantic[] {
  if (node.nodeName === "#text") {
    const value = (node as DefaultTreeAdapterMap["textNode"]).value;
    const text = pre ? value : value.replace(/\s+/gu, " ").trim();
    return text ? [text] : [];
  }
  if (!("childNodes" in node)) return [];
  const tag = "tagName" in node ? node.tagName : undefined;
  const children = node.childNodes.flatMap((child) => normalize(child, pre || tag === "pre"));
  if (!tag || tag === "div" || tag === "span") return children;
  const href = tag === "a" && "attrs" in node
    ? node.attrs.find((attr) => attr.name === "href")?.value
    : undefined;
  return [{ tag, ...(href === undefined ? {} : { href }), children }];
}

async function check(doc: Document, extension: "md" | "mdx", target: "server" | "browser") {
  const input = fixture(doc, extension === "mdx");
  const result = await compileContent(
    "production",
    "/project",
    input.source,
    undefined,
    `/project/page.${extension}`,
    target,
  );
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(result.compiledCode).toString("base64")}`
  );
  const html = renderToStaticMarkup(createElement(module.default as ComponentType, {}));
  assertEquals(normalize(parseFragment(html)), input.expected);
  assertEquals(result.frontmatter, input.frontmatter);
  return { html, expected: input.expected };
}

// Fixed seeds make CI reproducible; fast-check reports seed and shrunk path on
// failure. Replay by setting the failing property's seed and path below. At most
// 24 documents per dispatch/target, each under 2 KB; the deadline fails, not skips.
const parameters = {
  numRuns: 24,
  seed: 8325,
  interruptAfterTimeLimit: 30_000,
  markInterruptAsFailure: true,
  includeErrorInReport: true,
};

class HeadingMutationDetected extends Error {}

describe("content compiler semantic properties", () => {
  for (const extension of ["md", "mdx"] as const) {
    for (const target of ["server", "browser"] as const) {
      it(`renders generated .${extension} semantics for ${target}`, async () => {
        await fc.assert(
          fc.asyncProperty(document, (doc) => check(doc, extension, target).then(() => {})),
          parameters,
        );
      });
    }
  }

  it("rejects a deliberate rendered heading mutation with replay details", async () => {
    const verdict = await fc.check(
      fc.asyncProperty(document, async (doc) => {
        const { html, expected } = await check(doc, "mdx", "server");
        const mutated = html.replace(/<(\/?)h[1-6]\b/g, "<$1p");
        try {
          assertEquals(normalize(parseFragment(mutated)), expected);
        } catch {
          throw new HeadingMutationDetected("Rendered heading structure changed");
        }
      }),
      { ...parameters, numRuns: 1 },
    );
    assertEquals(verdict.failed, true);
    assertEquals(verdict.errorInstance instanceof HeadingMutationDetected, true);
    assertEquals(verdict.interrupted, false);
    assertEquals(typeof verdict.counterexamplePath, "string");
    assertEquals(verdict.seed, parameters.seed);
  });
});
