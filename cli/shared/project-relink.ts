/**
 * Project Relink
 *
 * Points this directory's local project link (`.veryfront/project.json`) at a
 * project the signed-in account can see, or removes the link. `veryfront link`,
 * `veryfront unlink` and the stale-link recovery in `veryfront up` and
 * `veryfront push` all go through here, so all of them treat the push receipt
 * beside the link the same way.
 *
 * @module cli/shared/project-relink
 */

import {
  INVALID_ARGUMENT,
  RESOURCE_NOT_FOUND,
  sanitizeTerminalDiagnosticText,
  VeryfrontError,
} from "veryfront/internal/errors";
import {
  type ApiClient,
  type NamedProjectReference,
  resolveNamedProjectReference,
} from "./config.ts";
import { clearPushReceipt, getProjectTarget } from "./deployment-provenance.ts";
import {
  clearProjectLink,
  PROJECT_LINK_RELATIVE_PATH,
  projectLinkSlugs,
  readProjectLink,
  readSharedProjectSlug,
  retargetSharedProjectAssociation,
  writeProjectLink,
} from "./project-link.ts";
import { getErrorStatus, type ProjectTargetRef } from "./project-resolution.ts";

/** A project slug or id: letters, digits, and hyphens, starting with a letter or digit. */
const PROJECT_REFERENCE_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/i;

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

/**
 * The files a relink reads and writes in the project directory. Production
 * uses the real `.veryfront/project.json`, veryfront.json and push receipt.
 */
export interface ProjectLinkFiles {
  readLink: typeof readProjectLink;
  writeLink: typeof writeProjectLink;
  clearLink: typeof clearProjectLink;
  retargetSharedAssociation: typeof retargetSharedProjectAssociation;
  readSharedSlug: typeof readSharedProjectSlug;
  /** The project the directory still names, as push, up and deploy resolve it. */
  resolveRemainingReference: (projectDir: string) => Promise<RemainingReference | null>;
  clearPushReceipt: typeof clearPushReceipt;
}

/** A project the directory still names, and where the name comes from. */
export interface RemainingReference {
  projectSlug: string;
  source: string;
}

const PROJECT_LINK_FILES: ProjectLinkFiles = {
  readLink: readProjectLink,
  writeLink: writeProjectLink,
  clearLink: clearProjectLink,
  retargetSharedAssociation: retargetSharedProjectAssociation,
  readSharedSlug: readSharedProjectSlug,
  resolveRemainingReference,
  clearPushReceipt,
};

/**
 * Run the link change that goes with a veryfront.json change already made,
 * and put veryfront.json back if it fails. The two files name the project
 * together, and veryfront.json outranks the link, so one changed without the
 * other would point commands at a project the link does not guard.
 */
async function withRollback(
  restore: (() => Promise<void>) | null,
  change: () => Promise<unknown>,
): Promise<void> {
  try {
    await change();
  } catch (error) {
    if (!restore) throw error;
    try {
      await restore();
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        `Could not update ${PROJECT_LINK_RELATIVE_PATH} or restore veryfront.json.`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * What to run after linking a directory to an existing project.
 *
 * That project already has source of its own, so the first upload from this
 * directory goes through `veryfront push`, which checks for remote changes,
 * rather than through `up`, which would publish without asking.
 */
export function describeRelinkNextStep(projectSlug: string): string {
  return `Run veryfront push to upload this folder to ${
    sanitizeTerminalDiagnosticText(projectSlug)
  } (it checks the ` +
    "project's existing source for conflicts first), then run veryfront up.";
}

/**
 * Link `projectDir` to the project `reference` names, after confirming that the
 * signed-in account can see it. Nothing is written when the lookup fails.
 *
 * The new link is marked `requiresPush`: the project already has source of its
 * own, so `up` and `deploy` refuse to publish this directory over it until
 * `veryfront push` uploads the source with its normal remote-conflict checks
 * and records a receipt for it. That holds whether or not a receipt exists. A
 * push receipt recorded for another project is kept too: it is the evidence
 * that this directory's source was never pushed to the newly linked project.
 *
 * A veryfront.json `projectSlug` written with the old link moves to the new
 * project, because it takes precedence over the link and would otherwise keep
 * naming the old one.
 */
export async function linkProjectDirectory(input: {
  projectDir: string;
  apiUrl: string;
  client: Pick<ApiClient, "get">;
  reference: string;
  /** The signed-in account's id, recorded in the link when known. */
  accountId?: string | null;
  files?: ProjectLinkFiles;
}): Promise<ProjectTargetRef> {
  const files = input.files ?? PROJECT_LINK_FILES;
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
  const previous = await files.readLink(input.projectDir);
  const restore = previous
    ? await files.retargetSharedAssociation(
      input.projectDir,
      projectLinkSlugs(previous),
      target.slug,
      input.apiUrl,
    )
    : null;
  await withRollback(restore, () =>
    files.writeLink(input.projectDir, {
      controlPlane: input.apiUrl,
      projectId: target.id,
      projectSlug: target.slug,
      requiresPush: true,
      ...(input.accountId ? { accountId: input.accountId } : {}),
    }));
  return target;
}

/** What an unlink left behind. */
export interface UnlinkOutcome {
  /**
   * The project this directory still names after the unlink, or null. While
   * it names one, the push receipt is kept with it.
   */
  keptProjectSlug: string | null;
  /**
   * Where that reference comes from: a file (veryfront.json,
   * veryfront.config.ts) or an environment variable. Null with the slug.
   */
  keptProjectSource: string | null;
}

/** The name to show for where a reference comes from. */
function referenceSourceName(reference: NamedProjectReference): string {
  return reference.source.kind === "environment" ? "VERYFRONT_PROJECT_SLUG" : reference.source.name;
}

/** The project this directory names, resolved the way push, up and deploy resolve it. */
async function resolveRemainingReference(projectDir: string): Promise<RemainingReference | null> {
  const reference = await resolveNamedProjectReference(projectDir);
  return reference
    ? { projectSlug: reference.projectSlug, source: referenceSourceName(reference) }
    : null;
}

/**
 * Keep the push receipt together with whatever still names a project.
 *
 * The receipt is the evidence of what this directory last uploaded. While
 * anything still names a project (environment, veryfront.config,
 * veryfront.json), `up` and `deploy` resolve that project and rely on the
 * receipt to refuse publishing over source this directory never pushed;
 * without it they would treat the directory as new and publish over the
 * project's existing source. So the decision uses the same resolution those
 * commands use, and the receipt goes only once it names no project.
 *
 * veryfront.json is also read strictly first: that resolution passes over a
 * veryfront.json it cannot parse, which may still name a project, and an
 * error here leaves the receipt where it is.
 */
async function clearPushReceiptUnlessProjectRemains(
  projectDir: string,
  files: ProjectLinkFiles,
): Promise<UnlinkOutcome> {
  const sharedSlug = await files.readSharedSlug(projectDir);
  const remaining = await files.resolveRemainingReference(projectDir) ??
    (sharedSlug === null ? null : { projectSlug: sharedSlug, source: "veryfront.json" });
  if (remaining === null) {
    await files.clearPushReceipt(projectDir);
    return { keptProjectSlug: null, keptProjectSource: null };
  }
  return { keptProjectSlug: remaining.projectSlug, keptProjectSource: remaining.source };
}

/**
 * Remove this directory's project link and the veryfront.json slug written with
 * it, so the next `veryfront up` creates a project for the signed-in account.
 * The push receipt goes too, unless something still names a project (the
 * environment, veryfront.config, or a veryfront.json slug the link did not
 * write), in which case it stays with that reference. `veryfront unlink` and
 * the stale-link recovery in `up` and `push` both go through here.
 */
export async function unlinkProjectDirectory(
  projectDir: string,
  files: ProjectLinkFiles = PROJECT_LINK_FILES,
): Promise<UnlinkOutcome> {
  const previous = await files.readLink(projectDir);
  const restore = previous
    ? await files.retargetSharedAssociation(projectDir, projectLinkSlugs(previous), null)
    : null;
  await withRollback(restore, () => files.clearLink(projectDir));
  return await clearPushReceiptUnlessProjectRemains(projectDir, files);
}

/**
 * Remove a link that cannot be read. It names no project, so no veryfront.json
 * slug is known to go with it, and veryfront.json is left as it is. The push
 * receipt goes only when nothing names a project any more.
 *
 * veryfront.json is read before the link is removed, so a veryfront.json that
 * cannot be read changes nothing.
 */
export async function unlinkUnreadableProjectLink(
  projectDir: string,
  files: ProjectLinkFiles = PROJECT_LINK_FILES,
): Promise<UnlinkOutcome> {
  await files.readSharedSlug(projectDir);
  await files.clearLink(projectDir);
  return await clearPushReceiptUnlessProjectRemains(projectDir, files);
}
