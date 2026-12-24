import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertNotEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { computeSourceDigest } from "../deployment-provenance.ts";
import {
  DEPENDENCY_LOCKFILE_PATH,
  serverOwnedOmittedSourceDigest,
  withoutServerOwnedSourceFiles,
} from "./server-owned-source.ts";

const LOCKFILE = JSON.stringify(
  { version: 1, pins: { react: { declared: "^19.2.4", version: "19.3.1" } } },
  null,
  2,
) + "\n";

const uploaded = [
  { path: "app/page.tsx", content: "pushed" },
  { path: "package.json", content: JSON.stringify({ dependencies: { react: "^19.2.4" } }) },
];
const withLockfile = [...uploaded, { path: DEPENDENCY_LOCKFILE_PATH, content: LOCKFILE }];

describe("serverOwnedOmittedSourceDigest", () => {
  it("answers the upload digest for a branch the API added a lockfile to", async () => {
    assertEquals(
      await serverOwnedOmittedSourceDigest(withLockfile, computeSourceDigest),
      await computeSourceDigest(uploaded),
    );
  });

  it("answers nothing for a branch that lists no server-owned file", async () => {
    assertEquals(await serverOwnedOmittedSourceDigest(uploaded, computeSourceDigest), undefined);
  });

  it("keeps a foreign edit alongside the lockfile different from the upload", async () => {
    const foreign = [
      { path: "app/page.tsx", content: "foreign" },
      uploaded[1]!,
      { path: DEPENDENCY_LOCKFILE_PATH, content: LOCKFILE },
    ];
    assertNotEquals(
      await serverOwnedOmittedSourceDigest(foreign, computeSourceDigest),
      await computeSourceDigest(uploaded),
    );
  });

  it("keeps a rewritten lockfile different from a receipt that already covered one", async () => {
    // A push preserves a remote-only lockfile into the digest it records, so
    // omitting the file cannot reproduce that digest.
    const rewritten = [...uploaded, { path: DEPENDENCY_LOCKFILE_PATH, content: "{}\n" }];
    assertNotEquals(
      await serverOwnedOmittedSourceDigest(rewritten, computeSourceDigest),
      await computeSourceDigest(withLockfile),
    );
    assertNotEquals(await computeSourceDigest(rewritten), await computeSourceDigest(withLockfile));
  });

  it("passes the remaining files to the digest it is given", async () => {
    let seen: readonly { path: string }[] = [];
    await serverOwnedOmittedSourceDigest(withLockfile, (files) => {
      seen = files;
      return Promise.resolve("sha256:" + "0".repeat(64));
    });
    assertEquals(seen.map((file) => file.path), ["app/page.tsx", "package.json"]);
  });
});

describe("withoutServerOwnedSourceFiles", () => {
  it("removes only the dependency lockfile", () => {
    assertEquals(
      withoutServerOwnedSourceFiles([
        ...withLockfile,
        { path: `nested/${DEPENDENCY_LOCKFILE_PATH}`, content: LOCKFILE },
      ]).map((file) => file.path),
      ["app/page.tsx", "package.json", `nested/${DEPENDENCY_LOCKFILE_PATH}`],
    );
  });
});
