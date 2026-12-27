/** The status of each `deno.json` export, for the public documentation. */

import type { EntryStatus, PublicApiPolicy } from "../api/public-api-policy.ts";

/** Top-level pages that only group entry points below them. */
export const SYNTHETIC_PARENTS: Record<string, { description: string }> = {
  platform: { description: "Environment variables in every runtime." },
};

export function readEntryStatuses(root: string): Map<string, EntryStatus> {
  const policy: PublicApiPolicy = JSON.parse(
    Deno.readTextFileSync(`${root}/scripts/api/public-api.json`),
  );
  return new Map(
    Object.entries(policy.entries)
      .map(([entry, { status }]) => [entry, status]),
  );
}

/** Which names on a stable entry point are not stable, in either policy form. */
export interface NameStatuses {
  /** The only stable names of an entry point, by entry point. */
  stableNames: Map<string, string[]>;
  /** The names that are still beta, by entry point. */
  betaNames: Map<string, Set<string>>;
}

export function nameStatuses(policy: PublicApiPolicy): NameStatuses {
  const stableNames = new Map<string, string[]>();
  const betaNames = new Map<string, Set<string>>();
  for (const [entry, { stableExports, unstableExports }] of Object.entries(policy.entries)) {
    if (stableExports) stableNames.set(entry, stableExports);
    if (unstableExports) betaNames.set(entry, new Set(unstableExports));
  }
  return { stableNames, betaNames };
}

export function readNameStatuses(root: string): NameStatuses {
  return nameStatuses(
    JSON.parse(Deno.readTextFileSync(`${root}/scripts/api/public-api.json`)),
  );
}

/** The page note for an entry point where only some names are stable, if any. */
export function stableNamesNote(names: string[], exported: string[]): string | undefined {
  // The list can outlive the other names: the check still compares with the last release.
  if (exported.every((name) => names.includes(name))) return undefined;
  return `**Only these names are stable:** ${
    names.map((name) => `\`${name}\``).join(", ")
  }. Every other name on this page can change or move in a minor release.`;
}

/**
 * Drop the internal entry points. They are for Veryfront's own packages and
 * hosts, so the public reference leaves them out.
 */
export function documentedExports<T>(
  exports: Record<string, T>,
  statuses: Map<string, EntryStatus>,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(exports)
      .filter(([entry]) => statuses.get(entry) !== "internal"),
  );
}
