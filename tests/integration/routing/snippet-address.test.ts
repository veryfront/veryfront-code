import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const OTHER_FILES = {
  ".env": "NAME=file-text",
  "AGENTS.md": "file-text",
  "skills/plan/SKILL.md": "file-text",
  "knowledge/notes.md": "file-text",
  "knowledge/notes.mdx": "file-text",
  "app/plan/page.mdx": "file-text",
  "app/plan/card.snippet.mdx": "file-text",
  "lib/data.snippet.ts": 'export const name = "file-text";',
  "package.json": '{"name":"file-text"}',
};

describe("the address of a snippet", () => {
  for (const environment of ["production", "preview"] as const) {
    it(`opens snippet files only, without a session, ${environment}`, async () => {
      const site = {
        name: "snippet-address",
        router: "app",
        environment,
        files: {
          ...OTHER_FILES,
          "app/page.tsx": "export default function Page() { return <p>Home</p>; }",
          "components/card.snippet.mdx": "Card text",
        },
      } as const;
      await withStoredSite(site, async (request) => {
        for (const file of [...Object.keys(OTHER_FILES), "lib/data.snippet.mdx"]) {
          for (const address of [`/@/${file}`, `/@/@/${file}`, `/@components/..%2f${file}`]) {
            const response = await request(address);
            assertEquals(response.status, 404, address);
            assertEquals((await response.text()).includes("file-text"), false, address);
          }
        }
        for (const address of ["/@/components/card.snippet.mdx", "/@components/card"]) {
          const response = await request(address);
          assertEquals(response.status, 200, address);
          assertStringIncludes(await response.text(), "Card text");
        }
      });
    });
  }
});
