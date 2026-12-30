import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { acceptsPreviewOrigin } from "./preview-origin.ts";

describe("preview origin", () => {
  it("uses the serialized form", () => {
    const site = "https://preview.example";
    assertEquals(acceptsPreviewOrigin(site, null), false);
    assertEquals(acceptsPreviewOrigin("null", null), false);
    assertEquals(acceptsPreviewOrigin("http://localhost:3000", site), true);
    assertEquals(acceptsPreviewOrigin("https://veryfront.org/", site), false);
    assertEquals(acceptsPreviewOrigin("https://veryfront.org, https://other.example", site), false);
  });
});
