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
