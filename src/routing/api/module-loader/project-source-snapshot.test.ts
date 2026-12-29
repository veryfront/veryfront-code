import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { dirname, fromFileUrl } from "#veryfront/compat/path";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import {
  createProjectSourceSnapshot,
  type ProjectSourceSnapshot,
} from "./project-source-snapshot.ts";

const PROJECT_DIR = dirname(fromFileUrl(import.meta.url));

function snapshotOf(readFile: (path: string) => Promise<string>) {
  return createProjectSourceSnapshot(PROJECT_DIR, { fs: { readFile } } as RuntimeAdapter);
}

describe("routing/api/module-loader/project-source-snapshot", () => {
  it("records transient identity reads but excludes invalid contents", async () => {
    for (const contentFailure of [false, true]) {
      const snapshot = await createProjectSourceSnapshot(PROJECT_DIR, {
        fs: {
          readFile: () => Promise.resolve("export const value = 1;"),
          readFileBytesWithinLimit: () =>
            Promise.reject(
              contentFailure ? new RangeError("too large") : new TypeError("fetch failed"),
            ),
        },
      } as unknown as RuntimeAdapter);
      await assertRejects(() => snapshot.locate(`${PROJECT_DIR}/virtual-entry.js`));
      assertEquals(snapshot.hasFailedRead(), !contentFailure);
    }
  });

  it("tells a failed read from a path that has no such file", async () => {
    const files = createFileSystem();
    const local = await snapshotOf((path) => files.readTextFile(path));
    await assertRejects(() => local.readTextFile(`${PROJECT_DIR}/no-such-file.ts`));
    // An import that names a directory fails on every try.
    await assertRejects(() => local.readTextFile(PROJECT_DIR));
    assertEquals(local.hasFailedRead(), false);

    const unavailable = await snapshotOf(() => Promise.reject(new Error("connection lost")));
    await assertRejects(() => unavailable.readTextFile(`${PROJECT_DIR}/loader.ts`));
    assertEquals(unavailable.hasFailedRead(), true);
  });

  it("does not count contents over the limit as a failed read", async () => {
    const snapshotOfBytes = (readFileBytesWithinLimit: () => Promise<Uint8Array>) =>
      createProjectSourceSnapshot(
        PROJECT_DIR,
        { fs: { readFileBytesWithinLimit } } as unknown as RuntimeAdapter,
      );
    const read = (snapshot: ProjectSourceSnapshot) =>
      snapshot.readTextFileWithinLimit(`${PROJECT_DIR}/config.json`, 4, "Config");

    const large = await snapshotOfBytes(() => Promise.reject(new RangeError("too large")));
    await assertRejects(() => read(large), TypeError, "Config exceeds 4 bytes");
    assertEquals(large.hasFailedRead(), false);

    const unavailable = await snapshotOfBytes(() => Promise.reject(new TypeError("fetch failed")));
    await assertRejects(() => read(unavailable), TypeError, "fetch failed");
    assertEquals(unavailable.hasFailedRead(), true);
  });
});
