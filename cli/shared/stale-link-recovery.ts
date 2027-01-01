/**
 * Stale-link recovery for `veryfront up` and `veryfront push`.
 *
 * When the local project link names a project this account cannot see, both
 * commands ask, in an interactive terminal only, whether to link an existing
 * project or create a new one. Anywhere else they fail with the classified
 * error, and nothing is linked or created without an answer.
 *
 * @module cli/shared/stale-link-recovery
 */

import { logInfo, logSuccess, logWarning } from "#cli/utils";
import { createApiClient, type ResolvedConfig } from "#cli/shared/config";
import {
  INVALID_ARGUMENT,
  PROJECT_LINK_STALE,
  RESOURCE_NOT_FOUND,
  sanitizeTerminalDiagnosticText,
  VeryfrontError,
} from "veryfront/internal/errors";
import {
  describeRelinkNextStep,
  linkProjectDirectory,
  unlinkProjectDirectory,
} from "./project-relink.ts";

/** The outcome of {@link recoverStaleProjectLink}. */
export type StaleLinkRecovery = "linked" | "unlinked" | "cancelled";

/** What recovery reads from and writes to; production uses the real link files and API. */
export interface StaleLinkRecoveryDependencies {
  /** Reads one answer from the person at the terminal. */
  prompt: (question: string) => Promise<string>;
  /** Points the directory at an existing project; defaults to linkProjectDirectory(). */
  link?: typeof linkProjectDirectory;
  /** Removes the directory's link; defaults to unlinkProjectDirectory(). */
  unlink?: (projectDir: string) => Promise<unknown>;
  /** The signed-in account's id, recorded in a new link when known. */
  accountId?: string | null;
  /**
   * Whether to print the command to run after linking an existing project.
   * `push` leaves it out because it goes on to push to that project itself.
   */
  announceNextStep?: boolean;
  /** The caller's HTTP transport for the project lookup; defaults to fetch. */
  transport?: typeof fetch;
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
 *   rather than publishing this folder over it without asking. `push` runs
 *   again against it, with its normal remote-conflict checks.
 * - "unlinked": the link is gone and the command runs again as it would in
 *   any unlinked folder: `up` creates a project through its name prompt, and
 *   `push` asks before it creates one.
 * - "cancelled": nothing changed.
 */
export async function recoverStaleProjectLink(
  projectDir: string,
  config: ResolvedConfig,
  error: VeryfrontError,
  dependencies: StaleLinkRecoveryDependencies,
): Promise<StaleLinkRecovery> {
  const {
    prompt,
    link = linkProjectDirectory,
    unlink = unlinkProjectDirectory,
    accountId,
    announceNextStep = true,
    transport,
  } = dependencies;
  logWarning(error.detail ?? error.message);
  console.log();
  const choice = (await prompt(
    "  Link an existing project (e), create a new project (n), or cancel (c)? [c]: ",
  )).trim().toLowerCase();

  if (choice === "e" || choice === "existing") {
    const client = createApiClient(config, transport);
    for (;;) {
      const reference = (await prompt("  Project slug (blank to cancel): ")).trim();
      if (!reference) return "cancelled";
      try {
        const project = await link({
          projectDir,
          apiUrl: config.apiUrl,
          client,
          reference,
          ...(accountId ? { accountId } : {}),
        });
        logSuccess(
          `Linked this directory to project ${sanitizeTerminalDiagnosticText(project.slug)}`,
        );
        if (announceNextStep) logInfo(describeRelinkNextStep(project.slug));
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
 * Offer stale-link recovery for a failed command, when that applies, and
 * return its outcome, or null when it does not apply.
 *
 * Without a person to ask (CI, agents, --json, --force, --dry-run, --quiet)
 * the classified error and its remedy are the answer: neither command picks or
 * creates a replacement project on its own. Recovery is also skipped once anything was
 * uploaded, or when the folder had no project (`config` null) to begin with.
 */
export async function offerStaleLinkRecovery(
  error: unknown,
  run: {
    projectDir: string;
    config: ResolvedConfig | null;
    sourceUploaded: boolean;
    /** --json, --dry-run, --force or --quiet: the run must not stop to ask. */
    unattended: boolean;
  },
  dependencies: StaleLinkRecoveryDependencies & { canPrompt: () => boolean },
): Promise<StaleLinkRecovery | null> {
  if (!run.config || run.sourceUploaded || run.unattended) return null;
  if (!isStaleProjectLinkError(error) || !dependencies.canPrompt()) return null;
  return await recoverStaleProjectLink(run.projectDir, run.config, error, dependencies);
}
