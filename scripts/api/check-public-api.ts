#!/usr/bin/env -S deno run --config=scripts/test.deno.json --frozen --allow-read --allow-write --allow-run=npm,tar,git
/**
 * Refuse an unapproved change to a stable `veryfront` export.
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

import { existsSync } from "#std/fs";
import { parseArgs } from "#std/flags";
import { fromFileUrl, join } from "#std/path";
import { comparePublicTypes, readPackageTree } from "./compare-public-types.ts";
import {
  type ApprovedBreaks,
  breakKey,
  contractTestBreaks,
  demotions,
  isGuardedExport,
  judge,
  policyProblems,
  type PublicApiPolicy,
  type PublicBreak,
  type ReleasedPublicApiPolicy,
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

async function changedContractTests(tag: string): Promise<PublicBreak[]> {
  const numstat = await mustRun("git", [
    "diff",
    "--numstat",
    "--no-renames",
    tag,
    "--",
    CONTRACT_TESTS,
  ]);
  return contractTestBreaks(numstat, (path) => {
    const file = join(ROOT, path);
    return existsSync(file) ? Deno.readTextFileSync(file) : undefined;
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
  const config = JSON.parse(Deno.readTextFileSync(join(ROOT, "deno.json")));
  const problems = policyProblems(policy, Object.keys(config.exports));
  if (problems.length) {
    console.error(problems.join("\n"));
    return 1;
  }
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
    const previous = readPackageTree(
      args.previous ?? await downloadLastRelease(workspace),
    );
    previousVersion = previous.version;
    const tag = `v${previousVersion}`;
    await ensureReleaseTag(tag);
    const before = await releasedJson<ReleasedPublicApiPolicy>(
      tag,
      POLICY_PATH,
    );
    approvals = unreleasedApprovals(
      approvals,
      await releasedJson<ApprovedBreaks[]>(tag, APPROVALS_PATH) ?? [],
    );
    // An entry point that was stable in the release stays guarded.
    const guarded = new Set([
      ...stableEntries(policy),
      ...before ? stableEntries(before) : [],
    ]);
    const comparison = comparePublicTypes(
      previous,
      next,
      guarded,
      (entry, name) => isGuardedExport(policy, before, entry, name),
    );
    breaks = [
      ...comparison.breaks,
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
      digests: Object.fromEntries(
        verdict.unapproved.flatMap((item) =>
          keys.includes(breakKey(item)) ? [[breakKey(item), item.digest]] : []
        ),
      ),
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
  report("Unapproved changes to stable exports:", verdict.unapproved);
  if (verdict.unusedApprovals.length > 0) {
    console.log(
      `\n${verdict.unusedApprovals.length} approvals match no break. The next --approve removes them.`,
    );
  }
  if (verdict.unapproved.length > 0) {
    console.log(
      '\nUndo the change, or approve it. See "Change the public API" in CONTRIBUTING.md.' +
        "\nIf an export only gained API response fields, approve it with --compatible." +
        "\nUse --only to approve other changes separately.",
    );
  }
  const failed = verdict.unapproved.length + verdict.needsMajor.length;
  if (failed === 0) console.log("\nNo unapproved breaks.");
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) Deno.exit(await main());
