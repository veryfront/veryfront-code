import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import {
  DEFAULT_VERYFRONT_DOCS_ORIGIN,
  parseVeryfrontDocsOrigin,
  renderVeryfrontDocsOrigin,
  resolveVeryfrontDocsOrigin,
  VERYFRONT_DOCS_ORIGIN_ENV,
} from "./docs-origin.ts";

describe("Veryfront docs origin", () => {
  it("defaults to the production origin when unset or blank", () => {
    assertEquals(DEFAULT_VERYFRONT_DOCS_ORIGIN, "https://veryfront.com");
    assertEquals(parseVeryfrontDocsOrigin(undefined), "https://veryfront.com");
    assertEquals(parseVeryfrontDocsOrigin("  "), "https://veryfront.com");
  });

  it("accepts a bare https origin", () => {
    assertEquals(parseVeryfrontDocsOrigin("https://veryfront.org"), "https://veryfront.org");
    assertEquals(
      parseVeryfrontDocsOrigin("https://docs.example.test:8443"),
      "https://docs.example.test:8443",
    );
  });

  for (
    const value of [
      "http://x",
      "https://veryfront.org/docs",
      "https://veryfront.org/",
      "https://veryfront.org?env=staging",
      "https://veryfront.org#docs",
      "https://user@veryfront.org",
      "veryfront.org",
      "not a url",
    ]
  ) {
    it(`rejects ${JSON.stringify(value)}`, () => {
      assertThrows(() => parseVeryfrontDocsOrigin(value), TypeError, VERYFRONT_DOCS_ORIGIN_ENV);
    });
  }

  it("reads the deployment value from the host environment", () => {
    setEnv(VERYFRONT_DOCS_ORIGIN_ENV, "https://veryfront.org");
    assertEquals(resolveVeryfrontDocsOrigin(), "https://veryfront.org");
    deleteEnv(VERYFRONT_DOCS_ORIGIN_ENV);
    assertEquals(resolveVeryfrontDocsOrigin(), "https://veryfront.com");
    setEnv(VERYFRONT_DOCS_ORIGIN_ENV, "http://x");
    assertThrows(() => resolveVeryfrontDocsOrigin(), TypeError, VERYFRONT_DOCS_ORIGIN_ENV);
    deleteEnv(VERYFRONT_DOCS_ORIGIN_ENV);
  });

  it("replaces every exact token and leaves other text unchanged", () => {
    assertEquals(
      renderVeryfrontDocsOrigin(
        "Read {{veryfront_docs_origin}}/docs/code/llms.txt and {{veryfront_docs_origin}}/docs/llms.txt.",
        "https://veryfront.org",
      ),
      "Read https://veryfront.org/docs/code/llms.txt and https://veryfront.org/docs/llms.txt.",
    );
    const untouched = "Read {{ veryfront_docs_origin }} and {{VERYFRONT_DOCS_ORIGIN}} as written.";
    assertEquals(renderVeryfrontDocsOrigin(untouched, "https://veryfront.org"), untouched);
  });

  it("renders structured system messages without dropping provider options", () => {
    assertEquals(
      renderVeryfrontDocsOrigin([{
        role: "system",
        content: "{{veryfront_docs_origin}}/docs/reference/llms.txt",
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      }], "https://veryfront.org"),
      [{
        role: "system",
        content: "https://veryfront.org/docs/reference/llms.txt",
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      }],
    );
  });
});
