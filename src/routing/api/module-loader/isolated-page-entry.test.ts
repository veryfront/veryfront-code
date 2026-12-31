import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { readIsolatedPageMetadata } from "./isolated-page-entry.ts";

const markup = (encoded: unknown) =>
  `<p>${encodeURIComponent(JSON.stringify(["id", encoded]))}</p>`;

describe("readIsolatedPageMetadata", () => {
  it("reads nested values, dates, URLs and missing values", () => {
    assertEquals(
      readIsolatedPageMetadata(markup(["object", [
        ["title", ["undefined"]],
        ["og", ["object", [["url", ["url", "https://example.com/"]]]]],
        ["tags", ["array", ["a", 1, null, ["date", 0]]]],
      ]])).metadata,
      {
        title: undefined,
        og: { url: new URL("https://example.com/") },
        tags: ["a", 1, null, new Date(0)],
      },
    );
  });

  it("reads past the tags that React adds", () => {
    const html = `<link rel="preconnect" href="https://example.com"/>${
      markup(["object", [["title", "Own"]]])
    }`;
    assertEquals(readIsolatedPageMetadata(html), { entryId: "id", metadata: { title: "Own" } });
  });

  it("keeps a key that names the prototype as plain data", () => {
    const { metadata } = readIsolatedPageMetadata(
      markup(["object", [["__proto__", ["object", [["title", "Own"]]]]]]),
    );
    assertEquals(Object.getPrototypeOf(metadata), Object.prototype);
    assertEquals(metadata.title, undefined);
  });

  it("rejects anything but the metadata of one page", () => {
    for (
      const html of [
        "",
        "<p></p>",
        "<h1>Page</h1>",
        "<p>%</p>",
        markup("text"),
        markup(["object", "text"]),
        markup(["object", [1]]),
        markup(["map", []]),
      ]
    ) {
      assertThrows(
        () => readIsolatedPageMetadata(html),
        Error,
        "metadata that cannot be read",
        html,
      );
    }
  });
});
