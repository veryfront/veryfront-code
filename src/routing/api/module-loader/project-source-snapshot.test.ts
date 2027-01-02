import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { dirname, fromFileUrl } from "#veryfront/compat/path";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { VeryfrontApiClient } from "#veryfront/platform/adapters/veryfront-api-client/index.ts";
import { FileCache } from "#veryfront/platform/adapters/fs/cache/file-cache.ts";
import { PathNormalizer } from "#veryfront/platform/adapters/fs/veryfront/path-normalizer.ts";
import { ReadOperations } from "#veryfront/platform/adapters/fs/veryfront/read-operations.ts";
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

  describe("reading ahead", () => {
    const file = (name: string) => `${PROJECT_DIR}/virtual/${name}`;
    const turn = () => new Promise((resolve) => setTimeout(resolve, 1));

    /** Waits for something that must happen, however busy the computer is. */
    async function until(happened: () => boolean): Promise<void> {
      const giveUpAt = Date.now() + 30_000;
      while (!happened()) {
        if (Date.now() > giveUpAt) throw new Error("It did not happen");
        await turn();
      }
    }

    /** A hosted project whose reads end only when the test says so. */
    async function hostedSnapshot(
      options: {
        maxFileBytes?: number;
        signal?: AbortSignal;
        isHosted?: boolean;
        size?: () => Promise<number>;
      } = {},
    ) {
      const reads = new Map<string, PromiseWithResolvers<string>>();
      const sized: string[] = [];
      const fs = {
        getUnderlyingAdapter: () => fs,
        getAdapterType: () => "test",
        isVeryfrontAdapter: () => options.isHosted ?? true,
        isMultiProjectMode: () => false,
        stat: async (path: string) => {
          sized.push(path);
          return { size: await (options.size?.() ?? 11), isDirectory: false };
        },
        readFile: (path: string) => {
          assertEquals(reads.has(path), false, "a file is read once");
          const read = Promise.withResolvers<string>();
          reads.set(path, read);
          return read.promise;
        },
      };
      const snapshot = await createProjectSourceSnapshot(
        PROJECT_DIR,
        { fs } as unknown as RuntimeAdapter,
        options,
      );
      return { snapshot, reads, sized };
    }

    const names = (count: number) => Array.from({ length: count }, (_, i) => file(`${i}.ts`));

    it("reads the named files together and gives the build the same read", async () => {
      const { snapshot, reads } = await hostedSnapshot();
      snapshot.readAhead([file("a.ts"), file("b.ts"), file("a.ts")]);
      await until(() => reads.size === 2);
      const located = snapshot.locate(file("b.ts"));
      reads.get(file("b.ts"))!.resolve("b");
      assertEquals(await located, file("b.ts"));
      assertEquals(await snapshot.readTextFile(file("b.ts")), "b");
      reads.get(file("a.ts"))!.resolve("a");
      assertEquals(await snapshot.readTextFile(file("a.ts")), "a");
      assertEquals(reads.size, 2);
    });

    it("shares its requests with another build, which can end first", async () => {
      const requests: string[] = [];
      const answer = Promise.withResolvers<void>();
      const client = {
        getRequestBranch: () => "main",
        getPublishedFileContent: async (path: string, options?: { signal?: AbortSignal }) => {
          requests.push(path);
          await answer.promise;
          options?.signal?.throwIfAborted();
          return `content of ${path}`;
        },
      } as unknown as VeryfrontApiClient;
      const readOps = new ReadOperations(
        client,
        new FileCache({ enabled: false, ttl: 1000, maxSize: 100 }),
        new PathNormalizer(),
        {
          isProductionMode: () => true,
          getReleaseId: () => "release-1",
          getContentContext: () => ({
            sourceType: "release",
            projectSlug: "one",
            releaseId: "release-1",
          }),
          isPersistentCacheInvalidated: () => false,
          isReleaseBeingInvalidated: () => false,
        },
      );
      readOps.setFileListReadyPromise(Promise.resolve());
      let asked = 0;
      const fs = {
        getUnderlyingAdapter: () => fs,
        getAdapterType: () => "test",
        isVeryfrontAdapter: () => true,
        isMultiProjectMode: () => false,
        readFile: (path: string, options?: { signal?: AbortSignal }) => {
          asked++;
          return readOps.readTextFile(path, options);
        },
      };
      const adapter = { fs } as unknown as RuntimeAdapter;
      const ended = await createProjectSourceSnapshot(PROJECT_DIR, adapter);
      const going = await createProjectSourceSnapshot(PROJECT_DIR, adapter);
      const paths = names(10);
      ended.readAhead(paths);
      going.readAhead(paths);
      await until(() => asked === 20 && requests.length >= 10);
      await turn();
      ended.stopReadingAhead();
      answer.resolve();
      const contents = await Promise.all(paths.map((path) => going.readTextFile(path)));
      assertEquals(contents.length, 10);
      assertEquals(requests.length, 10);
    });

    it("gets past a file that is named very often", async () => {
      const { snapshot, reads } = await hostedSnapshot();
      snapshot.readAhead([file("a.ts")]);
      await until(() => reads.size === 1);
      reads.get(file("a.ts"))!.resolve("a");
      await snapshot.readTextFile(file("a.ts"));
      const startedAt = performance.now();
      snapshot.readAhead([...Array(1_000_000).fill(file("a.ts")), file("b.ts")]);
      await until(() => reads.size === 2);
      // Work that grows with the square of the names takes more than a minute.
      assert(performance.now() - startedAt < 30_000);
    });

    it("reads a limited number of files at once, and none after the build", async () => {
      const { snapshot, reads } = await hostedSnapshot();
      snapshot.readAhead(names(50).slice(0, 20));
      snapshot.readAhead(names(50).slice(20));
      await until(() => reads.size >= 32);
      await turn();
      assertEquals(reads.size, 32);
      const [first, second] = [...reads.keys()];
      reads.get(first!)!.resolve("0");
      await until(() => reads.size === 33);
      snapshot.stopReadingAhead();
      reads.get(second!)!.resolve("1");
      snapshot.readAhead([file("late.ts")]);
      await turn();
      assertEquals(reads.size, 33);
    });

    it("pauses while the build leaves many files unused", async () => {
      const { snapshot, reads } = await hostedSnapshot();
      const all = names(200);
      snapshot.readAhead(all);
      const finished = new Set<string>();
      const finish = () => {
        for (const [path, read] of reads) {
          if (!finished.has(path)) read.resolve("x");
          finished.add(path);
        }
      };
      const finishedAnd = (happened: () => boolean) => () => {
        finish();
        return happened();
      };
      await until(finishedAnd(() => reads.size >= 128));
      for (let i = 0; i < 20; i++) {
        finish();
        await turn();
      }
      // Readers that were choosing a file when the limit was reached still read it.
      const paused = reads.size;
      assert(paused < 128 + 32, `${paused} files were read`);
      for (const path of Array.from(reads.keys())) await snapshot.readTextFile(path);
      await until(finishedAnd(() => reads.size === all.length));
    });

    it("pauses while the build leaves long files unused", async () => {
      const { snapshot, reads } = await hostedSnapshot();
      snapshot.readAhead(names(60));
      await until(() => reads.size === 32);
      const long = "x".repeat(8 * 1024 * 1024);
      const [first, ...others] = [...reads.keys()];
      reads.get(first!)!.resolve(long);
      await turn();
      for (const path of others) reads.get(path)!.resolve("");
      for (let i = 0; i < 20; i++) await turn();
      assertEquals(reads.size, 32);
      assertEquals((await snapshot.readTextFile(first!)).length, long.length);
      await until(() => reads.size > 32);
      snapshot.stopReadingAhead();
    });

    it("counts a failed read only when the build uses the file", async () => {
      const { snapshot, reads } = await hostedSnapshot();
      snapshot.readAhead([file("a.ts")]);
      await until(() => reads.size === 1);
      reads.get(file("a.ts"))!.reject(new Error("unavailable"));
      await turn();
      assertEquals(snapshot.hasFailedRead(), false);
      await assertRejects(() => snapshot.readTextFile(file("a.ts")), Error, "unavailable");
      assertEquals(snapshot.hasFailedRead(), true);
    });

    it("refuses a long file before reading it, and only when the build uses it", async () => {
      const { snapshot, reads, sized } = await hostedSnapshot({ maxFileBytes: 10 });
      snapshot.readAhead([file("a.ts")]);
      await until(() => sized.length === 1);
      await turn();
      assertEquals([snapshot.hasRefusedLongFile(), reads.size], [false, 0]);
      await assertRejects(() => snapshot.readTextFile(file("a.ts")), RangeError);
      assertEquals([snapshot.hasRefusedLongFile(), snapshot.hasFailedRead()], [true, false]);
      assertEquals([reads.size, sized.length], [0, 1]);
    });

    it("ends reading ahead when the build runs out of time", async () => {
      const build = new AbortController();
      const { snapshot, reads } = await hostedSnapshot({ signal: build.signal });
      snapshot.readAhead(names(50));
      await until(() => reads.size === 32);
      build.abort();
      const [first] = [...reads.keys()];
      reads.get(first!)!.resolve("0");
      await turn();
      assertEquals(reads.size, 32);

      const late = await hostedSnapshot({ signal: build.signal });
      late.snapshot.readAhead(names(1));
      for (let i = 0; i < 20; i++) await turn();
      assertEquals(late.reads.size, 0);
    });

    it("measures no further file name after the build", async () => {
      const size = Promise.withResolvers<number>();
      const { snapshot, sized } = await hostedSnapshot({
        maxFileBytes: 10,
        size: () => size.promise,
      });
      snapshot.readAhead([file("a.ts")]);
      await until(() => sized.length === 1);
      snapshot.stopReadingAhead();
      size.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      await turn();
      assertEquals(sized.length, 1);
    });

    it("starts no read when the build ends while a file is measured", async () => {
      const size = Promise.withResolvers<number>();
      const { snapshot, reads, sized } = await hostedSnapshot({
        maxFileBytes: 10,
        size: () => size.promise,
      });
      snapshot.readAhead([file("a.ts")]);
      await until(() => sized.length === 1);
      snapshot.stopReadingAhead();
      size.resolve(1);
      await turn();
      assertEquals(reads.size, 0);
    });

    it("leaves files outside the project and local files alone", async () => {
      const hosted = await hostedSnapshot();
      hosted.snapshot.readAhead([`${dirname(PROJECT_DIR)}/outside.ts`, file("a.ts")]);
      await until(() => hosted.reads.size > 0);
      await turn();
      assertEquals([...hosted.reads.keys()], [file("a.ts")]);
      const local = await hostedSnapshot({ isHosted: false });
      local.snapshot.readAhead([file("a.ts")]);
      for (let i = 0; i < 20; i++) await turn();
      assertEquals(local.reads.size, 0);
    });
  });
});
