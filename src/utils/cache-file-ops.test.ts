import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { isCacheWriteRaceError, verifyCacheFileExists, writeCacheFile } from "./cache-file-ops.ts";
import {
  __resetLoggerConfigForTests,
  __resetLogRecordEmitterForTests,
  __subscribeLogRecordEmitter,
  type LogEntry,
  LogLevel,
  setLogLevel,
} from "./logger/logger.ts";
import type { FileSystem } from "#veryfront/platform/compat/fs.ts";
import type { FileInfo } from "#veryfront/platform/adapters/base.ts";

const FILE_STAT: FileInfo = {
  isFile: true,
  isDirectory: false,
  isSymlink: false,
  size: 100,
  mtime: null,
};

const DIR_STAT: FileInfo = {
  isFile: false,
  isDirectory: true,
  isSymlink: false,
  size: 0,
  mtime: null,
};

function filesystemError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function createMockFs(overrides: Partial<FileSystem> = {}): FileSystem {
  return {
    readTextFile: () => Promise.resolve(""),
    readFile: () => Promise.resolve(new Uint8Array()),
    writeTextFile: () => Promise.resolve(),
    writeFile: () => Promise.resolve(),
    rename: () => Promise.resolve(),
    exists: () => Promise.resolve(true),
    stat: () => Promise.resolve(FILE_STAT),
    mkdir: () => Promise.resolve(),
    readDir: () => (async function* () {})(),
    remove: () => Promise.resolve(),
    makeTempDir: () => Promise.resolve("/tmp/test"),
    chmod: () => Promise.resolve(),
    ...overrides,
  } as FileSystem;
}

describe("cache-file-ops", () => {
  describe("writeCacheFile", () => {
    it("keeps core exports visible during concurrent writes to the same SSR artifact", async () => {
      const target = "/cache/core.ts.v0-1-1296-rc.54f2c6b7.mjs";
      const code =
        "export const useRouter = () => null; export const PageContextProvider = () => null;";
      const files = new Map([[target, code]]);
      const observed: string[] = [];
      const fs = createMockFs({
        writeTextFile: async (path, content) => {
          files.set(path, "");
          // Imports don't acquire writer locks: observe each truncate boundary.
          observed.push(files.get(target)!);
          await Promise.resolve();
          files.set(path, content);
        },
        rename: (from, to) => {
          files.set(to, files.get(from)!);
          files.delete(from);
          return Promise.resolve();
        },
        remove: (path) => {
          files.delete(path);
          return Promise.resolve();
        },
      });
      const results = await Promise.all(
        Array.from({ length: 8 }, () => writeCacheFile(fs, target, code)),
      );
      assertEquals(results, Array(8).fill(true));
      assertEquals(
        observed,
        Array(8).fill(code),
        "readers must retain every export during concurrent publication",
      );
      assertEquals([...files], [[target, code]], "no staged artifacts remain after publication");
    });

    it("creates parent directory, writes file, and verifies", async () => {
      const calls: string[] = [];
      const fs = createMockFs({
        mkdir: (path, opts) => {
          calls.push(`mkdir:${path}:${JSON.stringify(opts)}`);
          return Promise.resolve();
        },
        writeTextFile: (path, _data) => {
          calls.push(`write:${path}`);
          return Promise.resolve();
        },
        rename: (from, to) => {
          calls.push(`rename:${from}:${to}`);
          return Promise.resolve();
        },
        stat: (path) => {
          calls.push(`stat:${path}`);
          return Promise.resolve(FILE_STAT);
        },
      });

      const result = await writeCacheFile(fs, "/cache/dir/file.js", "content", "TEST");
      assertEquals(result, true);
      assertEquals(calls[0], 'mkdir:/cache/dir:{"recursive":true}');
      const stagedPath = calls[1]!.slice("write:".length);
      assertEquals(stagedPath.startsWith("/cache/dir/file.js.pending-"), true);
      assertEquals(calls[2], `rename:${stagedPath}:/cache/dir/file.js`);
      assertEquals(calls[3], "stat:/cache/dir/file.js");
    });

    it("throws when mkdir fails", async () => {
      const fs = createMockFs({
        mkdir: () => Promise.reject(new Error("permission denied")),
      });

      await assertRejects(
        () => writeCacheFile(fs, "/cache/dir/file.js", "content", "TEST"),
        Error,
        "permission denied",
      );
    });

    it("returns false when write race condition occurs (ENOENT)", async () => {
      const fs = createMockFs({
        writeTextFile: () => {
          const err = new Error("not found") as Error & { code: string };
          err.code = "ENOENT";
          return Promise.reject(err);
        },
      });

      const result = await writeCacheFile(fs, "/cache/dir/file.js", "content", "TEST");
      assertEquals(result, false);
    });

    it("throws on non-race write errors", async () => {
      const fs = createMockFs({
        writeTextFile: () => Promise.reject(new Error("disk full")),
      });

      await assertRejects(
        () => writeCacheFile(fs, "/cache/dir/file.js", "content", "TEST"),
        Error,
        "disk full",
      );
    });

    it("returns false when post-write verification finds a missing file", async () => {
      const fs = createMockFs({
        stat: () => Promise.reject(filesystemError("file gone", "ENOENT")),
      });

      const result = await writeCacheFile(fs, "/cache/dir/file.js", "content", "TEST");
      assertEquals(result, false);
    });

    it("propagates operational post-write verification failures", async () => {
      const fs = createMockFs({
        stat: () => Promise.reject(filesystemError("permission denied", "EACCES")),
      });

      await assertRejects(
        () => writeCacheFile(fs, "/cache/dir/file.js", "content", "TEST"),
        Error,
        "permission denied",
      );
    });

    it("returns false when stat says not a file", async () => {
      const fs = createMockFs({
        stat: () => Promise.resolve(DIR_STAT),
      });

      const result = await writeCacheFile(fs, "/cache/dir/file.js", "content", "TEST");
      assertEquals(result, false);
    });
  });

  describe("verifyCacheFileExists", () => {
    it("returns true when file exists", async () => {
      const fs = createMockFs({
        stat: () => Promise.resolve(FILE_STAT),
      });

      const result = await verifyCacheFileExists(fs, "/cache/file.js", "TEST");
      assertEquals(result, true);
    });

    it("returns false when file does not exist", async () => {
      const fs = createMockFs({
        stat: () => Promise.reject(filesystemError("not found", "ENOENT")),
      });

      const result = await verifyCacheFileExists(fs, "/cache/file.js", "TEST");
      assertEquals(result, false);
    });

    it("propagates operational existence-check failures", async () => {
      const fs = createMockFs({
        stat: () => Promise.reject(filesystemError("permission denied", "EACCES")),
      });

      await assertRejects(
        () => verifyCacheFileExists(fs, "/cache/file.js", "TEST"),
        Error,
        "permission denied",
      );
    });

    it("redacts the cache path from operational failure logs", async () => {
      const originalDebug = console.debug;
      const records: LogEntry[] = [];
      const path = "/srv/private workspace/cache/file.js";
      const fs = createMockFs({
        stat: () =>
          Promise.reject(filesystemError(`EACCES: permission denied, stat '${path}'`, "EACCES")),
      });

      console.debug = () => {};
      __resetLogRecordEmitterForTests();
      setLogLevel(LogLevel.DEBUG);
      const unsubscribe = __subscribeLogRecordEmitter((entry) => {
        records.push(entry);
      });

      try {
        await assertRejects(
          () => verifyCacheFileExists(fs, path, "TEST"),
          Error,
          "permission denied",
        );
      } finally {
        unsubscribe();
        __resetLogRecordEmitterForTests();
        __resetLoggerConfigForTests();
        console.debug = originalDebug;
      }

      assertEquals(records.length, 1);
      assertEquals(records[0]?.context?.error, "EACCES: permission denied, stat '[path]'");
      assertEquals(String(records[0]?.context?.error).includes("private workspace"), false);
    });

    it("propagates I/O failures instead of reporting a cache miss", async () => {
      const fs = createMockFs({
        stat: () => Promise.reject(filesystemError("input/output error", "EIO")),
      });

      await assertRejects(
        () => verifyCacheFileExists(fs, "/cache/file.js", "TEST"),
        Error,
        "input/output error",
      );
    });

    it("requires custom adapters to classify missing paths", async () => {
      const fs = createMockFs({
        stat: () => Promise.reject(new Error("not found")),
      });

      await assertRejects(
        () => verifyCacheFileExists(fs, "/cache/file.js", "TEST"),
        Error,
        "not found",
      );
    });

    it("returns false when path is a directory", async () => {
      const fs = createMockFs({
        stat: () => Promise.resolve(DIR_STAT),
      });

      const result = await verifyCacheFileExists(fs, "/cache/file.js", "TEST");
      assertEquals(result, false);
    });
  });

  describe("isCacheWriteRaceError", () => {
    it("returns true for ENOENT code", () => {
      const err = new Error("not found") as Error & { code: string };
      err.code = "ENOENT";
      assertEquals(isCacheWriteRaceError(err), true);
    });

    it("returns true for os error 22 TypeError", () => {
      const err = new TypeError("os error 22");
      assertEquals(isCacheWriteRaceError(err), true);
    });

    it("returns false for generic errors", () => {
      assertEquals(isCacheWriteRaceError(new Error("disk full")), false);
    });

    it("returns false for null/undefined", () => {
      assertEquals(isCacheWriteRaceError(null), false);
      assertEquals(isCacheWriteRaceError(undefined), false);
    });
  });
});
