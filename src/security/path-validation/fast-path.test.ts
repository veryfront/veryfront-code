import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { DenoFileSystemAdapter } from "#veryfront/platform/adapters/runtime/deno/filesystem-adapter.ts";
import { FILE_NOT_FOUND } from "#veryfront/errors/error-registry/general.ts";
import { PathValidationError } from "./index.ts";
import {
  compareFastPathResult,
  isFastPathEligible,
  type PathValidationFastPathMismatch,
  setPathValidationFastPathMismatchReporter,
  tryFastPhysicalValidation,
} from "./fast-path.ts";

const isWindows = Deno.build.os === "windows";

describe("path validation fast path eligibility", () => {
  it("is limited to built-in native adapters and no-follow policies", {
    ignore: isWindows,
  }, () => {
    const native = { fs: new DenoFileSystemAdapter() } as unknown as RuntimeAdapter;
    const nativeFs = native.fs;
    const copied = {
      fs: {
        lstat: (path: string) => nativeFs.lstat!(path),
        realPath: (path: string) => nativeFs.realPath!(path),
        stat: (path: string) => nativeFs.stat(path),
      },
    } as unknown as RuntimeAdapter;

    assertEquals(isFastPathEligible(native, "normal", false), true);
    assertEquals(isFastPathEligible(native, "strict", true), true);
    assertEquals(isFastPathEligible(native, "normal", true), false);
    assertEquals(isFastPathEligible(copied, "normal", false), false);
  });

  it("refuses a native adapter whose lstat, realPath or stat was overridden in place", {
    ignore: isWindows,
  }, () => {
    for (const method of ["lstat", "realPath", "stat"] as const) {
      const fs = new DenoFileSystemAdapter();
      const original = fs[method]!.bind(fs) as (path: string) => Promise<unknown>;
      Object.defineProperty(fs, method, { value: (path: string) => original(path) });

      assertEquals(
        isFastPathEligible({ fs } as unknown as RuntimeAdapter, "normal", false),
        false,
        `an own ${method} must drop native trust`,
      );
    }
  });
});

describe("path validation fast path filesystem calls", () => {
  type Entry = "dir" | "file" | "link";

  function countingAdapter(tree: Record<string, Entry>) {
    const calls: string[] = [];
    const notFound = (path: string) =>
      FILE_NOT_FOUND.create({ detail: "missing", context: { operation: "stat", path } });
    const fs = {
      lstat: (path: string) => {
        calls.push(`lstat ${path}`);
        const entry = tree[path];
        if (!entry) return Promise.reject(notFound(path));
        return Promise.resolve({
          isFile: entry === "file",
          isDirectory: entry === "dir",
          isSymlink: entry === "link",
        });
      },
      realPath: (path: string) => {
        calls.push(`realPath ${path}`);
        return tree[path] ? Promise.resolve(path) : Promise.reject(notFound(path));
      },
    };
    return { adapter: { fs } as unknown as RuntimeAdapter, calls };
  }

  const tree: Record<string, Entry> = {
    "/project": "dir",
    "/project/public": "dir",
    "/project/public/file.txt": "file",
    "/project/public/link": "link",
  };

  it("resolves a miss with one realPath of the deepest existing directory", async () => {
    const { adapter, calls } = countingAdapter(tree);
    const result = await tryFastPhysicalValidation(
      "/project/public/api/items",
      "/project",
      undefined,
      true,
      adapter,
    );

    assertEquals(result, {
      valid: false,
      error: "Path does not exist",
      code: PathValidationError.FILE_NOT_FOUND,
    });
    assertEquals(calls, [
      "lstat /project/public",
      "lstat /project/public/api",
      "realPath /project/public",
      "realPath /project",
    ]);
  });

  it("admits a hit with the walk plus the target and base realPaths", async () => {
    const { adapter, calls } = countingAdapter(tree);
    const result = await tryFastPhysicalValidation(
      "/project/public/file.txt",
      "/project",
      ["public"],
      true,
      adapter,
    );

    assertEquals(result, { valid: true, canonicalPath: "/project/public/file.txt" });
    assertEquals(calls, [
      "lstat /project/public",
      "lstat /project/public/file.txt",
      "realPath /project/public/file.txt",
      "realPath /project",
    ]);
  });

  it("defers on a symlink, a non-canonical path and a missing base", async () => {
    for (
      const [target, base] of [
        ["/project/public/link/x", "/project"],
        ["/project/public/../public/file.txt", "/project"],
        ["/project/public//file.txt", "/project"],
        ["/missing/public/file.txt", "/missing"],
      ]
    ) {
      const { adapter } = countingAdapter(tree);
      assertStrictEquals(
        await tryFastPhysicalValidation(target!, base!, undefined, true, adapter),
        undefined,
        `${target} must defer to the general path`,
      );
    }
  });
});

describe("path validation fast path shadow reporting", () => {
  afterEach(() => setPathValidationFastPathMismatchReporter(undefined));

  it("reports a disagreement without paths and never throws", () => {
    const reports: PathValidationFastPathMismatch[] = [];
    setPathValidationFastPathMismatchReporter((mismatch) => reports.push(mismatch));

    const same = compareFastPathResult(
      { valid: true, canonicalPath: "/a/secret" },
      { valid: false, code: PathValidationError.SYMLINK_DETECTED, error: "x" },
    );

    assertEquals(same, false);
    assertEquals(reports, [{
      fast: { valid: true },
      general: { valid: false, code: PathValidationError.SYMLINK_DETECTED },
      canonicalPathDiffers: true,
    }]);

    setPathValidationFastPathMismatchReporter(() => {
      throw new Error("reporter failed");
    });
    assertEquals(compareFastPathResult({ valid: true }, { valid: false }), false);
  });
});
