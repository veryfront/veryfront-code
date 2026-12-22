import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertNotEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { computeSourceDigest } from "../deployment-provenance.ts";
import { pushedBranchDigest } from "./branch-source.ts";

const uploaded = JSON.stringify({ dependencies: { react: "^19.2.4" } }, null, 2) + "\n";
const pinned = JSON.stringify({ dependencies: { react: "19.3.1" } }, null, 2) + "\n";
const files = [{ path: "app/page.tsx", content: "pushed" }, {
  path: "package.json",
  content: uploaded,
}];
const stored = [{ ...files[0]! }, { path: "package.json", content: pinned }];
const history = [{ react: "^19.2.4" }, { react: "19.3.1" }];

describe("pushedBranchDigest", () => {
  it("recovers the upload digest for API-proven dependency pins", async () => {
    assertEquals(
      await pushedBranchDigest(stored, uploaded, history),
      await computeSourceDigest(files),
    );
  });
  it("keeps foreign source different even alongside proven pins", async () => {
    assertNotEquals(
      await pushedBranchDigest(
        [{ path: "app/page.tsx", content: "foreign" }, stored[1]!],
        uploaded,
        history,
      ),
      await computeSourceDigest(files),
    );
  });
  it("does not accept an unproven rewrite, added dependency, section move or non-dependency edit", async () => {
    assertNotEquals(await pushedBranchDigest(stored, uploaded), await computeSourceDigest(files));
    for (
      const pkg of [
        { dependencies: { react: "19.3.1", zod: "4.0.0" } },
        { dependencies: {}, devDependencies: { react: "19.3.1" } },
        { dependencies: { react: "19.3.1" }, scripts: { start: "foreign" } },
      ]
    ) {
      const content = JSON.stringify(pkg, null, 2) + "\n";
      assertNotEquals(
        await pushedBranchDigest([stored[0]!, { path: "package.json", content }], uploaded, [
          ...history,
          { react: "19.3.1", zod: "4.0.0" },
        ]),
        await computeSourceDigest(files),
      );
    }
  });
});
