/**
 * Project Relink
 *
 * Points this directory's local project link (`.veryfront/project.json`) at a
 * project the signed-in account can see, or removes the link. `veryfront link`
 * and the stale-link recovery in `veryfront up` both go through here, so both
 * treat the push receipt beside the link the same way.
 *
 * @module cli/shared/project-relink
 */

import { INVALID_ARGUMENT, RESOURCE_NOT_FOUND, VeryfrontError } from "veryfront/errors";
import type { ApiClient } from "./config.ts";
import { clearPushReceipt, getProjectTarget } from "./deployment-provenance.ts";
import { clearProjectLink, PROJECT_LINK_RELATIVE_PATH } from "./project-link.ts";
import { getErrorStatus, persistProjectLink, type ProjectTargetRef } from "./project-resolution.ts";

/** A project slug or id: letters, digits, and hyphens, starting with a letter or digit. */
const PROJECT_REFERENCE_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/i;

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

/**
 * What to run after linking a directory to an existing project.
 *
 * That project already has source of its own, so the first upload from this
 * directory goes through `veryfront push`, which checks for remote changes,
 * rather than through `up`, which would publish without asking.
 */
export function describeRelinkNextStep(projectSlug: string): string {
  return `Run veryfront push to upload this folder to ${projectSlug} (it checks the ` +
    "project's existing source for conflicts first), then run veryfront up.";
}

/**
 * Link `projectDir` to the project `reference` names, after confirming that the
 * signed-in account can see it. Nothing is written when the lookup fails.
 *
 * Only the link changes. A push receipt recorded for another project is kept on
 * purpose: it is the evidence that this directory's source has never been
 * pushed to the newly linked project. With it, `up` and `deploy` refuse ("the
 * latest push targeted a different project") until `veryfront push` uploads
 * the source with its normal remote-conflict checks. Without it, `up` would
 * treat the existing project as never pushed and write its branch outright.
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
  return target;
}

/**
 * Remove this directory's project link and any push receipt for that project,
 * so the next `veryfront up` creates a project for the signed-in account.
 */
export async function unlinkProjectDirectory(projectDir: string): Promise<void> {
  await clearProjectLink(projectDir);
  // The receipt describes an upload to the project this link named, which a
  // new project never matches.
  await clearPushReceipt(projectDir);
}
