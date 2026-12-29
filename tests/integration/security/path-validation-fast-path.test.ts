import "#veryfront/schemas/_test-setup.ts";
/**
 * Differential tests for the physical path validation fast path, on real
 * temporary directory trees: every path and policy must produce exactly what
 * the general implementation produces. The hermetic unit tests live next to
 * the implementation in src/security/path-validation/fast-path.test.ts.
 */
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, afterEach, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { DenoFileSystemAdapter } from "#veryfront/platform/adapters/runtime/deno/filesystem-adapter.ts";
import { createSecureFs } from "#veryfront/security/secure-fs.ts";
import { validatePath, type ValidationOptions } from "#veryfront/security/path-validation/index.ts";
import {
  __fastPathAnswerCountForTests,
  __setPathValidationFastPathModeForTests,
  isFastPathEligible,
  type PathValidationFastPathMismatch,
  setPathValidationFastPathMismatchReporter,
  tryFastPhysicalValidation,
} from "#veryfront/security/path-validation/fast-path.ts";

const isWindows = Deno.build.os === "windows";

type Outcome =
  | { kind: "result"; valid: boolean; code?: string; error?: string; canonicalPath?: string }
  | { kind: "throw"; name: string };

async function outcomeOf(
  run: () => Promise<{
    valid: boolean;
    code?: string;
    error?: string;
    canonicalPath?: string;
  }>,
): Promise<Outcome> {
  try {
    const result = await run();
    return {
      kind: "result",
      valid: result.valid,
      code: result.code,
      error: result.error,
      canonicalPath: result.canonicalPath,
    };
  } catch (error) {
    return { kind: "throw", name: error instanceof Error ? error.name : typeof error };
  }
}

/**
 * Builds a tree with every shape the fast path must defer on or reproduce:
 * files, nested directories, symlinks inside and outside the base, dangling
 * and looping links, a file used as a directory, a mixed-case directory, and
 * a symlink to the base itself.
 */
async function createFixture(): Promise<{ root: string; base: string; linkedBase: string }> {
  const root = await makeTempDirWithOptions({ prefix: "vf-path-fast-" });
  const base = `${root}/project`;
  const outside = `${root}/outside`;
  for (const dir of [`${base}/public/sub/deep`, `${base}/app`, `${base}/Mixed`, outside]) {
    await Deno.mkdir(dir, { recursive: true });
  }
  for (
    const file of [
      `${base}/public/file.txt`,
      `${base}/public/sub/inner.txt`,
      `${base}/public/sub/deep/leaf.txt`,
      `${base}/app/page.tsx`,
      `${base}/Mixed/x.txt`,
      `${outside}/secret.txt`,
    ]
  ) {
    await Deno.writeTextFile(file, "fixture");
  }
  await Deno.symlink(`${base}/public/sub`, `${base}/public/link-inside`);
  await Deno.symlink(outside, `${base}/public/link-outside`);
  await Deno.symlink(`${base}/public/nope`, `${base}/public/dangling`);
  await Deno.symlink(`${base}/public/file.txt`, `${base}/public/file-link`);
  await Deno.symlink(`${base}/loop-b`, `${base}/loop-a`);
  await Deno.symlink(`${base}/loop-a`, `${base}/loop-b`);
  await Deno.symlink(outside, `${base}/top-link`);
  const linkedBase = `${root}/linked-project`;
  await Deno.symlink(base, linkedBase);
  return { root, base, linkedBase };
}

const RELATIVE_PATHS = [
  "public/file.txt",
  "public/missing.txt",
  "public/a/b/c.txt",
  "public/sub/inner.txt",
  "public/sub/deep/leaf.txt",
  "public/sub/deep/missing/leaf.txt",
  "public/file.txt/inside",
  "public/link-inside/inner.txt",
  "public/link-outside/secret.txt",
  "public/link-outside/missing.txt",
  "public/dangling",
  "public/dangling/child",
  "public/file-link",
  "loop-a/child",
  "top-link/secret.txt",
  "app/page.tsx",
  "app/missing.tsx",
  "Mixed/x.txt",
  "mixed/x.txt",
  "MIXED/missing.txt",
  "missing-top/child.txt",
  "public",
  "public/./file.txt",
  "public/../app/page.tsx",
  "public//file.txt",
  "public/sub/../file.txt",
  "public/missing/../file.txt",
  "../outside/secret.txt",
];

const POLICIES: Array<Omit<ValidationOptions, "baseDir" | "adapter">> = [];
for (const level of ["normal", "strict"] as const) {
  for (const followSymlinks of [false, true]) {
    for (const checkExists of [false, true]) {
      for (
        const allowedDirs of [undefined, ["public"], ["app", "mixed"], ["Mixed"], []] as Array<
          string[] | undefined
        >
      ) {
        POLICIES.push({ level, followSymlinks, checkExists, allowedDirs });
      }
    }
  }
}

describe("path validation fast path", () => {
  let fixture: { root: string; base: string; linkedBase: string };
  const adapter = { fs: new DenoFileSystemAdapter() } as unknown as RuntimeAdapter;

  beforeAll(async () => {
    if (isWindows) return;
    fixture = await createFixture();
  });

  afterAll(async () => {
    if (fixture) await Deno.remove(fixture.root, { recursive: true });
  });

  afterEach(() => {
    __setPathValidationFastPathModeForTests(undefined);
    setPathValidationFastPathMismatchReporter(undefined);
  });

  type Policy = (typeof POLICIES)[number];
  interface Case {
    label: string;
    baseDir: string;
    policy: Policy;
    path: string;
  }

  function allCases(): Case[] {
    const bases = [
      { label: "base", baseDir: fixture.base },
      { label: "linked", baseDir: fixture.linkedBase },
      { label: "missing", baseDir: `${fixture.root}/missing-project` },
    ];
    return bases.flatMap(({ label, baseDir }) =>
      POLICIES.flatMap((policy) => RELATIVE_PATHS.map((path) => ({ label, baseDir, policy, path })))
    );
  }

  /** Whether the fast path itself answers this case rather than deferring. */
  async function fastPathAnswers({ baseDir, policy, path }: Case): Promise<boolean> {
    const level = policy.level ?? "normal";
    if (!isFastPathEligible(adapter, level, policy.followSymlinks ?? false)) return false;
    const answer = await tryFastPhysicalValidation(
      `${baseDir}/${path}`,
      baseDir,
      policy.allowedDirs,
      policy.checkExists ?? false,
      adapter,
    ).catch(() => undefined);
    return answer !== undefined;
  }

  /** The general and fast outcomes for one case, described when they differ. */
  async function describeDifference(testCase: Case): Promise<string | undefined> {
    const options = { ...testCase.policy, baseDir: testCase.baseDir, adapter } as ValidationOptions;
    __setPathValidationFastPathModeForTests("off");
    const general = JSON.stringify(await outcomeOf(() => validatePath(testCase.path, options)));
    __setPathValidationFastPathModeForTests("on");
    const fast = JSON.stringify(await outcomeOf(() => validatePath(testCase.path, options)));
    if (general === fast) return undefined;
    const policy = JSON.stringify(testCase.policy);
    return `${testCase.label} ${policy} ${testCase.path}: general=${general} fast=${fast}`;
  }

  it("returns exactly what the general path returns for every path and policy", {
    ignore: isWindows,
  }, async () => {
    const cases = allCases();
    const differences: string[] = [];
    let answeredByFastPath = 0;

    for (const testCase of cases) {
      const difference = await describeDifference(testCase);
      if (difference !== undefined) differences.push(difference);
      if (await fastPathAnswers(testCase)) answeredByFastPath++;
    }

    assertEquals(differences, []);
    assertEquals(cases.length, 3 * POLICIES.length * RELATIVE_PATHS.length);
    // Guard against a vacuous comparison: the fast path must answer often.
    assertEquals(answeredByFastPath > 200, true, `fast path answered ${answeredByFastPath}`);
  });

  it("reports no disagreements in shadow mode and returns the general result", {
    ignore: isWindows,
  }, async () => {
    const mismatches: PathValidationFastPathMismatch[] = [];
    setPathValidationFastPathMismatchReporter((mismatch) => mismatches.push(mismatch));
    __setPathValidationFastPathModeForTests("shadow");

    for (const policy of POLICIES) {
      for (const path of RELATIVE_PATHS) {
        await validatePath(path, { ...policy, baseDir: fixture.base, adapter }).catch(() =>
          undefined
        );
      }
    }

    assertEquals(mismatches, []);
  });

  it("keeps SecureFs static-serving results identical through its validation snapshot", {
    ignore: isWindows,
  }, async () => {
    const run = async (mode: "off" | "on") => {
      __setPathValidationFastPathModeForTests(mode);
      const secureFs = createSecureFs({
        baseDir: fixture.base,
        adapter,
        context: "static-serving",
      });
      const outcomes: unknown[] = [];
      for (const path of RELATIVE_PATHS) {
        outcomes.push(
          await secureFs.stat(path).then(
            (info) => ({ isFile: info.isFile }),
            (error: Error & { slug?: string }) => ({ error: error.name, slug: error.slug }),
          ),
        );
      }
      return outcomes;
    };

    const off = await run("off");
    const answersBefore = __fastPathAnswerCountForTests();
    const on = await run("on");

    assertEquals(on, off);
    // SecureFs validates through snapshots of the native adapter; the fast
    // path must recognise them, or this comparison would be vacuous.
    assertEquals(
      __fastPathAnswerCountForTests() - answersBefore > 10,
      true,
      "the fast path must answer SecureFs static-serving validations",
    );
  });

  it("is off unless enabled", { ignore: isWindows }, async () => {
    __setPathValidationFastPathModeForTests(undefined);
    const calls: string[] = [];
    const root = await makeTempDirWithOptions({ prefix: "vf-path-fast-off-" });
    try {
      const fs = new DenoFileSystemAdapter();
      const realPath = fs.realPath.bind(fs);
      // Count realPath calls: the general path realPaths the missing target
      // itself, the fast path never does.
      Object.defineProperty(fs, "realPath", {
        value: (path: string) => {
          calls.push(path);
          return realPath(path);
        },
      });
      await validatePath("missing.txt", {
        baseDir: root,
        adapter: { fs } as unknown as RuntimeAdapter,
        followSymlinks: false,
      });
      assertEquals(calls.includes(`${root}/missing.txt`), true);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
});
