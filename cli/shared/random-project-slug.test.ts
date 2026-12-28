import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertMatch } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { generateRandomSlug } from "./random-project-slug.ts";
import { ADJECTIVES, NOUNS } from "./slug-words.ts";

describe("generateRandomSlug", () => {
  it("joins one adjective and one noun with a hyphen", () => {
    assertEquals(generateRandomSlug(() => 0), `${ADJECTIVES[0]}-${NOUNS[0]}`);
    assertEquals(generateRandomSlug(() => 0.9999), `${ADJECTIVES.at(-1)}-${NOUNS.at(-1)}`);
  });

  it("names a slug a project accepts", () => {
    for (let i = 0; i < 50; i++) assertMatch(generateRandomSlug(), /^[a-z]+-[a-z]+$/);
  });
});
