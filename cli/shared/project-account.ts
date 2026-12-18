/**
 * Project Account
 *
 * Which account a project belongs to, and whether `veryfront up` may push to
 * it without asking. A credential can be a member of several accounts, and a
 * project slug names a project in any of them, so a slug alone can send this
 * folder's source to a colleague's project (veryfront-issue-inbox#5667).
 *
 * `up` creates projects in the caller's own account: the API's default for
 * `POST /projects` is the caller's personal account. A project in any other
 * account needs the account named with `--account`, or a yes from a person.
 *
 * @module cli/shared/project-account
 */

import type { ApiClient } from "./config.ts";
import { getErrorStatus } from "./project-resolution.ts";

/** The account a project belongs to, as `GET /projects/{reference}` reports it. */
export interface ProjectAccount {
  id: string;
  name: string | null;
}

/** An account the credential can reach, as `GET /accounts` reports it. */
export interface ReachableAccount {
  id: string;
  slug: string;
  name: string;
  kind: "personal" | "team";
  membership?: { role?: string };
}

interface WireProject {
  id: string;
  slug: string;
  account_id?: string | null;
  account_name?: string | null;
}

/** The most accounts one lookup reads; the API's page limit. */
const ACCOUNT_PAGE_LIMIT = "100";

/**
 * The project `reference` names and its account, or null when the API does
 * not know the project. A project with no account yields `account: null`.
 */
export async function lookupProjectAccount(
  client: ApiClient,
  reference: string,
): Promise<{ project: { id: string; slug: string }; account: ProjectAccount | null } | null> {
  let project: WireProject;
  try {
    project = await client.get<WireProject>(`/projects/${reference}`);
  } catch (error) {
    if (getErrorStatus(error) === 404) return null;
    throw error;
  }
  const account = project.account_id
    ? { id: project.account_id, name: project.account_name ?? null }
    : null;
  return { project: { id: project.id, slug: project.slug }, account };
}

/** The accounts the credential can reach. */
export async function listReachableAccounts(client: ApiClient): Promise<ReachableAccount[]> {
  const page = await client.get<{ data?: ReachableAccount[] }>("/accounts", {
    limit: ACCOUNT_PAGE_LIMIT,
  });
  return Array.isArray(page.data) ? page.data : [];
}

/**
 * The account `up` creates projects in: the personal account the caller owns.
 * Null when there is not exactly one, so the caller cannot tell and must ask.
 */
export function ownAccount(accounts: ReachableAccount[]): ReachableAccount | null {
  const owned = accounts.filter((account) =>
    account.kind === "personal" && account.membership?.role === "owner"
  );
  return owned.length === 1 ? owned[0]! : null;
}

/**
 * Whether `value` (an account id or slug, as given to --account) names
 * `account`. An id is compared as is; a slug is looked up with the API's exact
 * slug filter, so an account on any page of the caller's accounts is found.
 */
export async function namesAccount(
  client: ApiClient,
  value: string,
  account: ProjectAccount,
): Promise<boolean> {
  const wanted = value.trim();
  if (wanted.toLowerCase() === account.id.toLowerCase()) return true;
  const page = await client.get<{ data?: ReachableAccount[] }>("/accounts", {
    slug: wanted,
    limit: "1",
  });
  return Array.isArray(page.data) && page.data[0]?.id === account.id;
}

/** How an account is named to a person: its name, else its id. */
export function describeAccount(account: ProjectAccount): string {
  return account.name ? `"${account.name}" (${account.id})` : account.id;
}
