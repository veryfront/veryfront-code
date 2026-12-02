/**
 * Project Relink
 *
 * Points this directory's local project link (`.veryfront/project.json`) at a
 * project the signed-in account can see, or removes the link. `veryfront link`
 * and the stale-link recovery in `veryfront up` both go through here, so the
 * link and the push receipt beside it always change together.
 *
 * @module cli/shared/project-relink
 */

import { INVALID_ARGUMENT, RESOURCE_NOT_FOUND, VeryfrontError } from "veryfront/errors";
import type { ApiClient } from "./config.ts";
import { clearPushReceipt, getProjectTarget, readPushReceipt } from "./deployment-provenance.ts";
import { clearProjectLink, PROJECT_LINK_RELATIVE_PATH } from "./project-link.ts";
import { getErrorStatus, persistProjectLink, type ProjectTargetRef } from "./project-resolution.ts";

/** A project slug or id: letters, digits, and hyphens, starting with a letter or digit. */
const PROJECT_REFERENCE_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/i;

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

/**
 * Remove a push receipt that records an upload to a different project.
 *
 * A receipt for another project can never validate against the new link, so
 * keeping it only blocks every later `up` and `deploy` with "the latest push
 * targeted a different project". Without it, `deploy` still refuses until this
 * directory is pushed to the linked project.
 */
async function clearPushReceiptForOtherProject(
  projectDir: string,
  projectId: string | null,
): Promise<void> {
  const receipt = await readPushReceipt(projectDir);
  if (!receipt) return;
  if (projectId !== null && receipt.projectId === projectId) return;
  await clearPushReceipt(projectDir);
}

/**
 * Link `projectDir` to the project `reference` names, after confirming that the
 * signed-in account can see it. Nothing is written when the lookup fails.
 */
export async function linkProjectDirectory(input: {
  projectDir: string;
  apiUrl: string;
  client: Pick<ApiClient, "get">;
  reference: string;
}): Promise<ProjectTargetRef> {
  const reference = input.reference.trim();
  if (!PROJECT_REFERENCE_PATTERN.test(reference)) {
    throw INVALID_ARGUMENT.create({
      detail: `"${input.reference}" is not a project slug. ` +
        "Use the slug shown on the project's Settings page, for example veryfront link my-app.",
      context: { reference: input.reference },
    });
  }

  let project: ProjectTargetRef;
  try {
    project = await getProjectTarget(input.client as ApiClient, encodeURIComponent(reference));
  } catch (error) {
    if (error instanceof VeryfrontError || getErrorStatus(error) !== 404) throw error;
    throw RESOURCE_NOT_FOUND.create({
      detail: `Project "${reference}" was not found. It may not exist, or it may belong to an ` +
        "account other than the one you are logged in as. Run veryfront whoami to check which " +
        "account is signed in.",
      context: { reference },
      cause: error,
    });
  }

  // The link is read back strictly, so a response that cannot be written as a
  // valid link would strand the directory with an unreadable file.
  if (!isNonEmptyTrimmedString(project?.id) || !isNonEmptyTrimmedString(project?.slug)) {
    throw new Error(
      `The API returned an incomplete project for "${reference}", so ${PROJECT_LINK_RELATIVE_PATH} was not changed.`,
    );
  }

  const target = { id: project.id, slug: project.slug };
  await persistProjectLink(input.projectDir, { apiUrl: input.apiUrl }, target);
  await clearPushReceiptForOtherProject(input.projectDir, target.id);
  return target;
}

/**
 * Remove this directory's project link and any push receipt for that project,
 * so the next `veryfront up` creates a project for the signed-in account.
 */
export async function unlinkProjectDirectory(projectDir: string): Promise<void> {
  await clearProjectLink(projectDir);
  await clearPushReceiptForOtherProject(projectDir, null);
}
