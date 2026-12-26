#!/usr/bin/env -S deno run --config=scripts/test.deno.json --frozen --allow-read --allow-write --allow-run=npm,tar,git
/**
 * Refuse an unapproved break to a stable `veryfront` export.
 *
 * Compares the built package in `npm/` with the last release on npm, and the
 * public contract tests with the ones in that release.
 *
 * Usage, after `deno task build:npm`:
 *   deno task public-api:check
 *   deno task public-api:check --approve --reason "..." --migration "..."
 *   deno task public-api:check --approve --only ./tool#tool --reason ... --migration ...
 *   deno task public-api:check --previous <package directory>
 */

import { parseArgs } from "#std/flags";
import { walkSync } from "#std/fs/walk";
import { fromFileUrl, join, relative } from "#std/path";
import {
  comparePublicTypes,
  type PublicBreak,
  readPackageTree,
} from "./compare-public-types.ts";
import {
  type ApprovedBreaks,
  breakKey,
  demotions,
  isStable,
  judge,
  type PublicApiPolicy,
  stableEntries,
  unreleasedApprovals,
} from "./public-api-policy.ts";

const ROOT = fromFileUrl(new URL("../../", import.meta.url));
const POLICY_PATH = "scripts/api/public-api.json";
const APPROVALS_PATH = "scripts/api/approved-breaks.json";
const CONTRACT_TESTS = "tests/integration/public-api";

async function run(
  command: string,
  args: string[],
  cwd = ROOT,
): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const output = await new Deno.Command(command, {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const decoder = new TextDecoder();
  return {
    success: output.success,
    stdout: decoder.decode(output.stdout),
    stderr: decoder.decode(output.stderr),
  };
}

async function mustRun(
  command: string,
  args: string[],
  cwd?: string,
): Promise<string> {
  const result = await run(command, args, cwd);
  if (!result.success) {
    throw new Error(`${command} ${args.join(" ")} failed:\n${result.stderr}`);
  }
  return result.stdout;
}

/** Retry a registry call, so a short outage does not look like an API break. */
async function retryNpm(args: string[], cwd: string): Promise<void> {
  for (let attempt = 1;; attempt++) {
    try {
      await mustRun("npm", args, cwd);
      return;
    } catch (error) {
      if (attempt === 3) throw error;
      console.error(`npm ${args[0]} failed. Trying again.`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
}

async function downloadLastRelease(directory: string): Promise<string> {
  await retryNpm([
    "pack",
    "veryfront@latest",
    "--ignore-scripts",
    "--silent",
    "--pack-destination",
    directory,
  ], directory);
  const archive = [...Deno.readDirSync(directory)]
    .find(({ name }) => name.endsWith(".tgz"));
  if (!archive) throw new Error("npm pack produced no archive.");
  await mustRun("tar", ["-xzf", archive.name], directory);
  return join(directory, "package");
}

/** Pinned React and Node.js types, so public types that use them are judged. */
async function externalTypes(directory: string): Promise<Map<string, string>> {
  for (const file of ["package.json", "package-lock.json"]) {
    Deno.copyFileSync(
      join(ROOT, "scripts/api/types", file),
      join(directory, file),
    );
  }
  await retryNpm(["ci", "--ignore-scripts", "--silent"], directory);
  const files = new Map<string, string>();
  for (
    const file of walkSync(join(directory, "node_modules"), {
      includeDirs: false,
      match: [/\.d\.[cm]?ts$/, /package\.json$/],
    })
  ) {
    files.set(
      "/" + relative(directory, file.path).replaceAll("\\", "/"),
      Deno.readTextFileSync(file.path),
    );
  }
  return files;
}

async function ensureReleaseTag(tag: string): Promise<void> {
  if (
    (await run("git", ["rev-parse", "--verify", `${tag}^{commit}`])).success
  ) {
    return;
  }
  await mustRun("git", [
    "fetch",
    "--no-tags",
    "--depth=1",
    "origin",
    `refs/tags/${tag}:refs/tags/${tag}`,
  ]);
}

/**
 * A public contract test states behavior a project relies on. New assertions
 * are free. Changing or deleting a released line is a behavior break.
 */
async function changedContractTests(tag: string): Promise<PublicBreak[]> {
  const output = await mustRun("git", [
    "diff",
    "--numstat",
    "--no-renames",
    tag,
    "--",
    CONTRACT_TESTS,
  ]);
  return output.split("\n").flatMap((line) => {
    const [, deleted, path] = line.split("\t");
    if (!path || deleted === "0") return [];
    return [{
      entry: path,
      kind: "contract-test-changed" as const,
      detail: `${deleted} released lines changed or removed.`,
    }];
  });
}

async function releasedJson<T>(
  tag: string,
  path: string,
): Promise<T | undefined> {
  const listed = await mustRun("git", [
    "ls-tree",
    "--name-only",
    tag,
    path,
  ]);
  if (listed.trim() === "") return undefined; // Released before this file existed.
  return JSON.parse(await mustRun("git", ["show", `${tag}:${path}`]));
}

function report(title: string, breaks: PublicBreak[]): void {
  if (breaks.length === 0) return;
  console.log(`\n${title}`);
  for (const item of breaks) {
    console.log(`  ${breakKey(item)}\n    ${item.detail}`);
  }
}

async function main(): Promise<number> {
  const args = parseArgs(Deno.args, {
    boolean: ["approve", "compatible"],
    string: ["previous", "next", "reason", "migration", "only"],
    default: { next: "npm" },
  });
  const policy: PublicApiPolicy = JSON.parse(
    Deno.readTextFileSync(join(ROOT, POLICY_PATH)),
  );
  let approvals: ApprovedBreaks[] = JSON.parse(
    Deno.readTextFileSync(join(ROOT, APPROVALS_PATH)),
  );
  const next = readPackageTree(
    args.next!.startsWith("/") ? args.next! : join(ROOT, args.next!),
  );
  const workspace = Deno.makeTempDirSync({ prefix: "veryfront-public-api-" });
  let breaks: PublicBreak[];
  let previousVersion: string;
  try {
    const releaseDirectory = join(workspace, "release");
    const typesDirectory = join(workspace, "types");
    Deno.mkdirSync(releaseDirectory);
    Deno.mkdirSync(typesDirectory);
    const [release, types] = await Promise.all([
      args.previous ?? downloadLastRelease(releaseDirectory),
      externalTypes(typesDirectory),
    ]);
    const previous = readPackageTree(release);
    previousVersion = previous.version;
    const tag = `v${previousVersion}`;
    await ensureReleaseTag(tag);
    const before = await releasedJson<PublicApiPolicy>(tag, POLICY_PATH);
    approvals = unreleasedApprovals(
      approvals,
      await releasedJson<ApprovedBreaks[]>(tag, APPROVALS_PATH) ?? [],
    );
    // An entry point that was stable in the release stays guarded.
    const guarded = new Set([
      ...stableEntries(policy),
      ...before ? stableEntries(before) : [],
    ]);
    const comparison = comparePublicTypes(previous, next, {
      entries: guarded,
      externalTypes: types,
    });
    breaks = [
      ...comparison.breaks.filter(({ entry, name }) =>
        isStable(policy, entry, name) ||
        (before !== undefined && isStable(before, entry, name))
      ),
      ...demotions(before, policy),
      ...await changedContractTests(tag),
    ];
    console.log(
      `Compared ${comparison.comparedExports} exports in ${comparison.comparedEntries} stable entry points: ${previousVersion} -> ${next.version}.`,
    );
  } finally {
    Deno.removeSync(workspace, { recursive: true });
  }

  const versions = { previous: previousVersion, next: next.version };
  let verdict = judge(breaks, approvals, versions);
  if (args.approve && verdict.unapproved.length > 0) {
    const { reason, migration } = args;
    if (!reason?.trim() || !migration?.trim()) {
      console.error("--approve needs --reason and --migration.");
      return 2;
    }
    const { only = "" } = args;
    const keys = [...new Set(verdict.unapproved.map(breakKey))]
      .filter((item) => item.startsWith(only))
      .sort((a, b) => a.localeCompare(b));
    if (keys.length === 0) {
      console.error(`No unapproved break starts with "${only}".`);
      return 2;
    }
    console.log(`Approving:\n  ${keys.join("\n  ")}`);
    const unused = new Set(verdict.unusedApprovals);
    const kept = approvals
      .map((item) => ({
        ...item,
        breaks: item.breaks.filter((key) => !unused.has(key)),
      }))
      .filter((item) => item.breaks.length > 0);
    kept.push({
      reason,
      migration,
      ...args.compatible ? { compatible: true } : {},
      breaks: keys,
    });
    Deno.writeTextFileSync(
      join(ROOT, APPROVALS_PATH),
      JSON.stringify(kept, null, 2) + "\n",
    );
    verdict = judge(breaks, kept, versions);
  }

  report("Approved breaks:", verdict.approved);
  report(
    `Approved, but only a new major version can ship these (last release ${previousVersion}):`,
    verdict.needsMajor,
  );
  report("Unapproved breaks to stable exports:", verdict.unapproved);
  if (verdict.unusedApprovals.length > 0) {
    console.log(
      `\n${verdict.unusedApprovals.length} approvals match no break. The next --approve removes them.`,
    );
  }
  if (verdict.unapproved.length > 0) {
    console.log(
      '\nKeep the old export working, or approve the break. See "Change the public API" in CONTRIBUTING.md.',
    );
  }
  const failed = verdict.unapproved.length + verdict.needsMajor.length;
  if (failed === 0) console.log("\nNo unapproved breaks.");
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) Deno.exit(await main());
