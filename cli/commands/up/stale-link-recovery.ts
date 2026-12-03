/**
 * Stale-link recovery for `veryfront up`.
 *
 * When Deploy Execution reports that the local project link names a project
 * this account cannot see, `up` asks, in an interactive terminal only, whether
 * to link an existing project or create a new one.
 *
 * @module cli/commands/up/stale-link-recovery
 */

import { logInfo, logSuccess, logWarning } from "#cli/utils";
import { createApiClient, type ResolvedConfig } from "#cli/shared/config";
import {
  INVALID_ARGUMENT,
  PROJECT_LINK_STALE,
  RESOURCE_NOT_FOUND,
  VeryfrontError,
} from "veryfront/errors";
import {
  describeRelinkNextStep,
  linkProjectDirectory,
  unlinkProjectDirectory,
} from "../../shared/project-relink.ts";

/** The outcome of {@link recoverStaleProjectLink}. */
export type StaleLinkRecovery = "linked" | "unlinked" | "cancelled";

/** What recovery reads from and writes to; production uses the real link files and API. */
export interface StaleLinkRecoveryDependencies {
  /** Reads one answer from the person at the terminal. */
  prompt: (question: string) => Promise<string>;
  /** Points the directory at an existing project; defaults to linkProjectDirectory(). */
  link?: typeof linkProjectDirectory;
  /** Removes the directory's link; defaults to unlinkProjectDirectory(). */
  unlink?: typeof unlinkProjectDirectory;
}

/**
 * Whether `error` says the local project link names a project this account
 * cannot see. Deploy Execution raises it before it pushes or builds anything,
 * so the link can still be changed and the run started again.
 */
export function isStaleProjectLinkError(error: unknown): error is VeryfrontError {
  return error instanceof VeryfrontError && error.slug === PROJECT_LINK_STALE.slug;
}

/** A slug that is malformed or not visible to this account: the person can try another. */
function isRetryableLookupError(error: unknown): error is VeryfrontError {
  return error instanceof VeryfrontError &&
    (error.slug === RESOURCE_NOT_FOUND.slug || error.slug === INVALID_ARGUMENT.slug);
}

/**
 * Ask how to replace a stale project link, and apply the answer.
 *
 * - "linked": the directory now points at an existing project. That project
 *   has source of its own, so `up` stops here and names `veryfront push`
 *   rather than publishing this folder over it without asking.
 * - "unlinked": the link is gone and `up` runs again to create a project
 *   through the same path, and the same name prompt, as any unlinked folder.
 * - "cancelled": nothing changed.
 */
export async function recoverStaleProjectLink(
  projectDir: string,
  config: ResolvedConfig,
  error: VeryfrontError,
  dependencies: StaleLinkRecoveryDependencies,
): Promise<StaleLinkRecovery> {
  const { prompt, link = linkProjectDirectory, unlink = unlinkProjectDirectory } = dependencies;
  logWarning(error.detail ?? error.message);
  console.log();
  const choice = (await prompt(
    "  Link an existing project (e), create a new project (n), or cancel (c)? [c]: ",
  )).trim().toLowerCase();

  if (choice === "e" || choice === "existing") {
    const client = createApiClient(config);
    for (;;) {
      const reference = (await prompt("  Project slug (blank to cancel): ")).trim();
      if (!reference) return "cancelled";
      try {
        const project = await link({ projectDir, apiUrl: config.apiUrl, client, reference });
        logSuccess(`Linked this directory to project ${project.slug}`);
        logInfo(describeRelinkNextStep(project.slug));
        return "linked";
      } catch (lookupError) {
        // The link is unchanged; ask again instead of losing the stale-link context.
        if (!isRetryableLookupError(lookupError)) throw lookupError;
        logWarning(lookupError.detail ?? lookupError.message);
      }
    }
  }

  if (choice === "n" || choice === "new") {
    await unlink(projectDir);
    logSuccess("Removed the link to the missing project");
    return "unlinked";
  }

  return "cancelled";
}

/**
 * Offer stale-link recovery for a failed Deploy Execution, when that applies,
 * and return its outcome, or null when it does not apply.
 *
 * Without a person to ask (CI, agents, --json, --force, --dry-run) the
 * classified error and its remedy are the answer: `up` never picks or creates
 * a replacement project on its own. Recovery is also skipped once anything was
 * uploaded, or when the folder had no project (`config` null) to begin with.
 */
export async function offerStaleLinkRecovery(
  error: unknown,
  run: {
    projectDir: string;
    config: ResolvedConfig | null;
    sourceUploaded: boolean;
    /** --json, --dry-run or --force: the run must not stop to ask. */
    unattended: boolean;
  },
  dependencies: StaleLinkRecoveryDependencies & { canPrompt: () => boolean },
): Promise<StaleLinkRecovery | null> {
  if (!run.config || run.sourceUploaded || run.unattended) return null;
  if (!isStaleProjectLinkError(error) || !dependencies.canPrompt()) return null;
  return await recoverStaleProjectLink(run.projectDir, run.config, error, dependencies);
}
