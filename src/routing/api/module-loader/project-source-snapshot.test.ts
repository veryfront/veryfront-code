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
  it("measures the file that a hosted read takes", async () => {
    const missing = () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    for (
      const [path, sizes] of [
        ["entry", { "entry.tsx": 11, "entry.ts": 1 }],
        ["entry", { "entry": 11, "entry.tsx": 1 }],
        ["entry.js", { "entry.tsx": 11 }],
        ["entry.mjs", { "entry.mjs.ts": 11 }],
      ] as [string, Record<string, number>][]
    ) {
      const reads: string[] = [];
      const fs = {
        getUnderlyingAdapter: () => fs,
        isVeryfrontAdapter: () => true,
        isMultiProjectMode: () => false,
        readFile: (file: string) => Promise.resolve(String(reads.push(file))),
        stat: (file: string) => {
          const size = sizes[file.slice(PROJECT_DIR.length + 1)];
          return size === undefined ? missing() : Promise.resolve({ size, isDirectory: false });
        },
      };
      const adapter = { fs } as unknown as RuntimeAdapter;
      const file = `${PROJECT_DIR}/${path}`;
      const short = await createProjectSourceSnapshot(PROJECT_DIR, adapter, { maxFileBytes: 10 });
      await assertRejects(() => short.readTextFile(file), RangeError);
      assertEquals([short.hasRefusedLongFile(), reads], [true, []]);
      const long = await createProjectSourceSnapshot(PROJECT_DIR, adapter, { maxFileBytes: 11 });
      await long.readTextFile(file);
      assertEquals([long.hasRefusedLongFile(), reads], [false, [file]]);
    }
  });

  it("tries the typed filename only after a missing JavaScript file", async () => {
    const stem = `${PROJECT_DIR}/virtual-entry`;
    for (const code of ["ENOENT", "EACCES"]) {
      const snapshot = await createProjectSourceSnapshot(PROJECT_DIR, {
        fs: {
          readFile: () => Promise.resolve("original"),
          readFileBytesWithinLimit: (path: string) =>
            path === stem + ".ts"
              ? Promise.resolve(new TextEncoder().encode("original"))
              : Promise.reject(Object.assign(new Error(code), { code })),
        },
      } as unknown as RuntimeAdapter);
      if (code === "ENOENT") {
        assertEquals(await snapshot.locate(stem + ".js"), stem + ".ts");
        assertEquals(snapshot.hasFailedRead(), false);
      } else {
        await assertRejects(() => snapshot.locate(stem + ".js"), Error, code);
        assertEquals(snapshot.hasFailedRead(), true);
      }
    }
  });

  it("rejects a changed source before a sibling can match its earlier bytes", async () => {
    const stem = `${PROJECT_DIR}/virtual-entry`;
    const cases = [[stem + ".js", stem + ".js"], [stem, stem + ".tsx"]] as const;
    for (const [requested, changed] of cases) {
      const probes: string[] = [];
      const snapshot = await createProjectSourceSnapshot(PROJECT_DIR, {
        fs: {
          readFile: () => Promise.resolve("original"),
          readFileBytesWithinLimit: (path: string) => {
            probes.push(path);
            if (path === changed) return Promise.resolve(new TextEncoder().encode("changed"));
            if (path === stem + ".mjs") {
              return Promise.resolve(new TextEncoder().encode("original"));
            }
            return Promise.reject(Object.assign(new Error("Missing"), { code: "ENOENT" }));
          },
        },
      } as unknown as RuntimeAdapter);
      await assertRejects(() => snapshot.locate(requested), TypeError, "Project source changed");
      assertEquals(probes, [changed]);
      assertEquals(snapshot.hasFailedRead(), true);
    }
  });

  it("recovers a hosted source ending when bounded stem reads also resolve extensions", async () => {
    const stem = `${PROJECT_DIR}/virtual-entry`;
    const snapshot = await createProjectSourceSnapshot(PROJECT_DIR, {
      fs: {
        readFile: () => Promise.resolve("original"),
        readFileBytesWithinLimit: (path: string) =>
          path === stem || path === stem + ".js"
            ? Promise.resolve(new TextEncoder().encode("original"))
            : Promise.reject(Object.assign(new Error("Missing"), { code: "ENOENT" })),
      },
    } as unknown as RuntimeAdapter);
    assertEquals(await snapshot.locate(stem), stem + ".js");
  });

  it("rejects a recovered identity that conflicts with an earlier snapshot read", async () => {
    const stem = `${PROJECT_DIR}/virtual-entry`;
    const module = `${stem}.mjs`;
    const snapshot = await createProjectSourceSnapshot(PROJECT_DIR, {
      fs: {
        readFile: (path: string) => Promise.resolve(path === module ? "old" : "new"),
        readFileBytesWithinLimit: (path: string) =>
          path === module
            ? Promise.resolve(new TextEncoder().encode("new"))
            : Promise.reject(Object.assign(new Error("Missing"), { code: "ENOENT" })),
      },
    } as unknown as RuntimeAdapter);
    assertEquals(await snapshot.readTextFile(module), "old");
    await assertRejects(() => snapshot.locate(stem), TypeError, "Project source changed");
    assertEquals(snapshot.hasFailedRead(), true);
    assertEquals(await snapshot.readTextFile(module), "old");
  });

  it("uses the verified hosted MJS bytes throughout preparation without a listing", async () => {
    const stem = `${PROJECT_DIR}/virtual-entry`;
    const module = `${stem}.mjs`;
    const initial = "export const value = 1;";
    const reads: string[] = [];
    let exactReads = 0;
    let source = initial;
    const snapshot = await createProjectSourceSnapshot(PROJECT_DIR, {
      fs: {
        readFile: (path: string) => {
          reads.push(path);
          return Promise.resolve(source);
        },
        readFileBytesWithinLimit: (path: string) => {
          if (path !== module) {
            return Promise.reject(Object.assign(new Error("Missing"), { code: "ENOENT" }));
          }
          exactReads++;
          const bytes = new TextEncoder().encode(source);
          source = "export const value = 2;";
          return Promise.resolve(bytes);
        },
      },
    } as unknown as RuntimeAdapter);
    assertEquals(await snapshot.locate(stem), module);
    assertEquals(await snapshot.locate(module), module);
    assertEquals(await snapshot.readTextFile(module), initial);
    assertEquals(await snapshot.readTextFileWithinLimit(module, 128, "Module"), initial);
    await assertRejects(() => snapshot.readTextFileWithinLimit(module, 4, "Module"), TypeError);
    assertEquals(reads, [stem]);
    assertEquals(exactReads, 1);
    assertEquals(snapshot.hasFailedRead(), false);
  });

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

  it("distinguishes the background size limit from a failed read", async () => {
    const snapshot = await createProjectSourceSnapshot(PROJECT_DIR, {
      fs: { stat: () => Promise.resolve({ size: 5 }) },
    } as unknown as RuntimeAdapter, { maxFileBytes: 4 });
    await assertRejects(() => snapshot.readTextFile(`${PROJECT_DIR}/long.ts`), RangeError);
    assertEquals(snapshot.hasRefusedLongFile(), true);
    assertEquals(snapshot.hasFailedRead(), false);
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
