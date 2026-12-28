import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { insertAtHeadEnd, readDocumentStructure } from "./document-structure.ts";

/** Mark the positions that were found: H = head end, B = body start, E = body end. */
function mark(html: string): string {
  const { headEnd, bodyStart, bodyEnd } = readDocumentStructure(html);
  let result = html;
  for (const [position, name] of [[bodyEnd, "E"], [bodyStart, "B"], [headEnd, "H"]] as const) {
    if (position !== undefined) {
      result = `${result.slice(0, position)}[${name}]${result.slice(position)}`;
    }
  }
  return result;
}

const TAGS = `</head><body></body>`;

describe("html/document-structure", () => {
  it("finds the head and body", () => {
    assertEquals(
      mark(
        `<!DOCTYPE html>\n<html lang="a>b"><head><meta name="x"></head>\n<body class="own">Hi</body></html>`,
      ),
      `<!DOCTYPE html>\n<html lang="a>b"><head><meta name="x">[H]</head>\n<body class="own">[B]Hi[E]</body></html>`,
    );
  });

  for (
    const [name, element] of Object.entries({
      "a script": `<script>const a = '${TAGS}';</script>`,
      "a script with a comment": `<script><!-- '${TAGS}' --></script>`,
      "a script with a nested script":
        `<script><!-- <script>'${TAGS}'</script> '${TAGS}' --></script>`,
      "a style": `<style>a::after { content: '${TAGS}' }</style>`,
      "a title": `<title>${TAGS}</title>`,
      "a noscript": `<noscript>${TAGS}</noscript>`,
      "a comment": `<!-- ${TAGS} -->`,
      "a comment with an odd end": `<!-- ${TAGS} --!>`,
      "an attribute": `<meta content="${TAGS}">`,
      "a template": `<template><p>${TAGS}</p><template>${TAGS}</template>${TAGS}</template>`,
    })
  ) {
    it(`ignores tags in ${name}`, () => {
      assertEquals(
        mark(`<html><head>${element}</head><body>${element}</body></html>`),
        `<html><head>${element}[H]</head><body>[B]${element}[E]</body></html>`,
      );
    });
  }

  it("ends the head where a browser does", () => {
    assertEquals(
      mark(`<html><head><meta name="x"><div></div></head><body></body></html>`),
      `<html><head><meta name="x">[H][B]<div></div></head><body>[E]</body></html>`,
    );
    assertEquals(
      mark(`<html><head> text</head><body></body></html>`),
      `<html><head> [H][B]text</head><body>[E]</body></html>`,
    );
  });

  it("reads unusual markup as a browser does", () => {
    for (
      const [html, expected] of [
        [`<html><head></x'><body>'</head>`, `<html><head></x'>[H]<body>[B]'</head>`],
        [`<html><head><</head><body></body>`, `<html><head>[H][B]<</head><body>[E]</body>`],
        [`<html><head><!--></head><body></body>`, `<html><head><!-->[H]</head><body>[B][E]</body>`],
        [
          `<html><head><script>'</script\u00a0><body>'</script></head><body></body>`,
          `<html><head><script>'</script\u00a0><body>'</script>[H]</head><body>[B][E]</body>`,
        ],
        [
          `<html><head>\ufeff</head><body></body>`,
          `<html><head>[H][B]\ufeff</head><body>[E]</body>`,
        ],
        [
          `<html><head></head><body><svg><title/></svg></body><!-- </body> --></html>`,
          `<html><head>[H]</head><body>[B]<svg><title/></svg>[E]</body><!-- </body> --></html>`,
        ],
        [`<html><head><?x></head><body></body>`, `<html><head><?x>[H]</head><body>[B][E]</body>`],
      ] as const
    ) {
      assertEquals(mark(html), expected);
    }
  });

  it("finds nothing after an element that never ends", () => {
    for (const element of ["<script>", "<!-- ", `<meta content="`, "<template>"]) {
      const { headEnd, bodyStart, bodyEnd } = readDocumentStructure(
        `<html><head>${element}</head><body></body></html>`,
      );
      assertEquals([headEnd, bodyStart, bodyEnd], [undefined, undefined, undefined], element);
    }
  });

  it("lists the elements in the head", () => {
    const { headElements } = readDocumentStructure(
      `<html><head><title>One</title><meta property="og:title" content="x"></head><body><title>Two</title></body></html>`,
    );
    assertEquals(
      headElements.map(({ tagName, attributes }) => [tagName, attributes]),
      [["title", {}], ["meta", { property: "og:title", content: "x" }]],
    );
  });

  it("adds markup at the end of the head", () => {
    assertEquals(
      insertAtHeadEnd(`<html><head><script>'</head>'</script></head></html>`, "<style>$&</style>"),
      `<html><head><script>'</head>'</script><style>$&</style>\n</head></html>`,
    );
    assertEquals(insertAtHeadEnd("<html><body></body></html>", "x"), "<html><body></body></html>");
  });
});
