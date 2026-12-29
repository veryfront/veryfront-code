/**
 * Which `veryfront` exports are stable, and which breaks are approved.
 *
 * `public-api.json` gives every entry point in `deno.json` one status:
 *
 * - `stable`: follows semantic versioning. `check-public-api.ts` guards it.
 * - `beta`: documented and usable, but can change in a minor release.
 * - `internal`: for Veryfront's own packages and hosts. No compatibility promise.
 * - `remove`: repeats another entry point and is planned for removal.
 */

import { createHash } from "node:crypto";

export type BreakKind =
  | "entry-removed"
  | "export-removed"
  | "changed"
  | "no-longer-stable"
  | "contract-test-changed";

export interface PublicBreak {
  /** An entry point such as `./agent`, or the module of a private declaration. */
  entry: string;
  /** Absent when the whole entry point is gone. */
  name?: string;
  kind: BreakKind;
  detail: string;
  /** Identifies the new state, so an approval covers no later change. */
  digest: string;
}

/** The digest of something that is gone: it cannot change any further. */
export const REMOVED = "removed";

export function textDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export type EntryStatus = "stable" | "beta" | "internal" | "remove";

export interface EntryPolicy {
  status: EntryStatus;
  /** When set, only these exports of a stable entry point are stable. */
  stableExports?: string[];
  /** Exports of a stable entry point that are not stable yet. */
  unstableExports?: string[];
}

export interface PublicApiPolicy {
  entries: Record<string, EntryPolicy>;
}

export interface ApprovedBreaks {
  /** Why the break is needed. */
  reason: string;
  /** What a project has to change. Use "None" when nothing changes, typed test fixtures included. */
  migration: string;
  /**
   * `true` when application code does not have to change, for example when a
   * REST API response gains a required field. Typed test fixtures may need it.
   */
  compatible?: boolean;
  /** `<entry>#<export> <kind>`, as the check prints it. */
  breaks: string[];
  /** For each break, the exact state that was approved. */
  digests: Record<string, string>;
}

const STATUSES = new Set<string>(["stable", "beta", "internal", "remove"]);

/** Report entry points without a status, and statuses without an entry point. */
export function policyProblems(
  policy: PublicApiPolicy,
  entries: Iterable<string>,
): string[] {
  const exported = new Set(entries);
  const problems: string[] = [];
  for (const entry of exported) {
    if (!policy.entries[entry]) {
      problems.push(
        `${entry} is exported from deno.json but has no status in scripts/api/public-api.json.`,
      );
    }
  }
  for (const [entry, value] of Object.entries(policy.entries)) {
    if (!exported.has(entry)) {
      problems.push(`${entry} has a status but deno.json does not export it.`);
    }
    if (!STATUSES.has(value.status)) {
      problems.push(`${entry} has an unknown status "${value.status}".`);
    }
    if (value.stableExports && value.unstableExports) {
      problems.push(
        `${entry} lists both stableExports and unstableExports. Use one.`,
      );
    }
    if (
      value.status !== "stable" &&
      (value.stableExports || value.unstableExports)
    ) {
      problems.push(`${entry} lists exports but is not stable.`);
    }
  }
  return problems;
}

/**
 * A stable entry point cannot be demoted to dodge the check: its previous
 * status still applies, and dropping it is itself a break.
 */
export function demotions(
  previous: PublicApiPolicy | undefined,
  next: PublicApiPolicy,
): PublicBreak[] {
  const breaks: PublicBreak[] = [];
  for (const [entry, before] of Object.entries(previous?.entries ?? {})) {
    if (before.status !== "stable") continue;
    const after = next.entries[entry];
    if (after?.status !== "stable") {
      breaks.push({
        entry,
        kind: "no-longer-stable",
        detail: `The status is now ${after?.status ?? "missing"}, was stable.`,
        digest: after?.status ?? REMOVED,
      });
      continue;
    }
    const names = new Set([
      ...before.stableExports ?? [],
      ...after.stableExports ?? [],
      ...after.unstableExports ?? [],
    ]);
    for (const name of names) {
      if (isStable(previous!, entry, name) && !isStable(next, entry, name)) {
        breaks.push({
          entry,
          name,
          kind: "no-longer-stable",
          detail: "The export was stable.",
          digest: REMOVED,
        });
      }
    }
    if (!before.stableExports && after.stableExports) {
      breaks.push({
        entry,
        kind: "no-longer-stable",
        detail: "Only the listed exports are still stable.",
        digest: textDigest(after.stableExports.join("\n")),
      });
    }
  }
  return breaks;
}

/**
 * A public contract test states behavior a project relies on. New assertions
 * are free. Changing or deleting a released line is a behavior break. The digest
 * covers the whole file, because later edits can weaken the replaced lines.
 */
export function contractTestBreaks(
  numstat: string,
  readFile: (path: string) => string | undefined,
): PublicBreak[] {
  return numstat.split("\n").flatMap((line) => {
    const [, deleted, path] = line.split("\t");
    if (!path || deleted === "0") return [];
    const text = readFile(path);
    return [{
      entry: path,
      kind: "contract-test-changed" as const,
      detail: `${deleted} released lines changed or removed.`,
      digest: text === undefined ? REMOVED : textDigest(text),
    }];
  });
}

export function stableEntries(policy: PublicApiPolicy): string[] {
  return Object.entries(policy.entries)
    .filter(([, value]) => value.status === "stable")
    .map(([entry]) => entry);
}

export function isStable(
  policy: PublicApiPolicy,
  entry: string,
  name: string | undefined,
): boolean {
  const value = policy.entries[entry];
  if (value?.status !== "stable") return false;
  if (name === undefined) return true;
  if (value.stableExports) return value.stableExports.includes(name);
  return !value.unstableExports?.includes(name);
}

export function breakKey({ entry, name, kind }: PublicBreak): string {
  const target = name === undefined ? entry : `${entry}#${name}`;
  return `${target} ${kind}`;
}

export interface Verdict {
  approved: PublicBreak[];
  unapproved: PublicBreak[];
  /** Approved, but only a new major version may ship them. */
  needsMajor: PublicBreak[];
  /** Approvals that match no break. */
  unusedApprovals: string[];
}

/**
 * Drop the approvals the last release already contains. Their breaks shipped
 * with it, so they must not approve a later break of the same export.
 */
export function unreleasedApprovals(
  approvals: ApprovedBreaks[],
  released: ApprovedBreaks[],
): ApprovedBreaks[] {
  const spentKey = (approval: ApprovedBreaks, key: string) =>
    JSON.stringify([key, approval.reason, approval.migration]);
  const spent = new Set(
    released.flatMap((item) => item.breaks.map((key) => spentKey(item, key))),
  );
  return approvals
    .map((item) => ({
      ...item,
      breaks: item.breaks.filter((key) => !spent.has(spentKey(item, key))),
    }))
    .filter((item) => item.breaks.length > 0);
}

/** Sort breaks by approval, and hold real breaks for the next major version. */
export function judge(
  breaks: PublicBreak[],
  approvals: ApprovedBreaks[],
  versions: { previous: string; next: string },
): Verdict {
  const approvalFor = new Map<string, ApprovedBreaks[]>();
  for (const approval of approvals) {
    if (!approval.reason?.trim() || !approval.migration?.trim()) {
      throw new Error(
        "Every approval in scripts/api/approved-breaks.json needs a reason and a migration.",
      );
    }
    for (const key of approval.breaks) {
      approvalFor.set(key, [...approvalFor.get(key) ?? [], approval]);
    }
  }
  // Before 1.0 a minor or patch release may still break, once approved.
  const previousMajor = major(versions.previous);
  const majorIsFree = previousMajor === 0 ||
    major(versions.next) > previousMajor;
  const verdict: Verdict = {
    approved: [],
    unapproved: [],
    needsMajor: [],
    unusedApprovals: [],
  };
  const used = new Set<string>();
  for (const item of breaks) {
    const key = breakKey(item);
    const approvals = approvalFor.get(key) ?? [];
    // An approval of an earlier version stays: its migration still applies.
    if (approvals.length > 0) used.add(key);
    const approval = approvals.find(({ digests }) =>
      Boolean(item.digest) && digests?.[key] === item.digest
    );
    if (!approval) {
      verdict.unapproved.push(item);
      continue;
    }
    if (approvals.every(({ compatible }) => compatible) || majorIsFree) {
      verdict.approved.push(item);
    } else verdict.needsMajor.push(item);
  }
  verdict.unusedApprovals = [...approvalFor.keys()].filter((key) =>
    !used.has(key)
  );
  return verdict;
}

function major(version: string): number {
  const match = /^(\d+)\.\d+\.\d+/.exec(version);
  if (!match) throw new Error(`"${version}" is not a semantic version.`);
  return Number(match[1]);
}
