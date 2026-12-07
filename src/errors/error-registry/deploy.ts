import { defineError } from "../types.ts";

export const DEPLOYMENT_ERROR = defineError({
  slug: "deployment-error",
  category: "DEPLOY",
  status: 500,
  title: "Deployment process failed",
  suggestion: "Check deployment logs for details",
});

export const PLATFORM_ERROR = defineError({
  slug: "platform-error",
  category: "DEPLOY",
  status: 500,
  title: "Platform-specific error",
  suggestion: "Check platform documentation and requirements",
});

export const ENV_VAR_MISSING = defineError({
  slug: "env-var-missing",
  category: "DEPLOY",
  status: 500,
  title: "Required environment variable missing",
  suggestion: "Set the required environment variable",
});

export const PRODUCTION_BUILD_REQUIRED = defineError({
  slug: "production-build-required",
  category: "DEPLOY",
  status: 400,
  title: "Production build required",
  suggestion: "Run 'veryfront build' before deploying",
});

export const ENVIRONMENT_NOT_FOUND = defineError({
  slug: "environment-not-found",
  category: "DEPLOY",
  status: 404,
  title: "Deployment environment not found",
  suggestion: "Check environment names with: veryfront config",
});

export const ENVIRONMENT_NOT_ROUTABLE = defineError({
  slug: "environment-not-routable",
  category: "DEPLOY",
  status: 400,
  title: "Environment name has no Veryfront-hosted address",
  suggestion:
    "Deploy to staging or production, or attach a custom domain to this environment in Studio. Preview accepts no deployments: veryfront push updates it",
});

/**
 * Veryfront's managed Preview environment renders the latest source on the
 * main branch. It has no release to swap, so the API refuses deployments to it.
 */
export const PREVIEW_DEPLOYMENT_NOT_ALLOWED = defineError({
  slug: "preview-deployment-not-allowed",
  category: "DEPLOY",
  status: 400,
  title: "Preview does not accept deployments",
  suggestion:
    "Preview serves the latest push to main: run veryfront push to update it, or deploy to staging or production",
});

export const RELEASE_MISSING_VERSION = defineError({
  slug: "release-missing-version",
  category: "DEPLOY",
  status: 500,
  title: "Release has no version",
  suggestion: "Try again or check the build logs in Studio",
});

export const RELEASE_BUILD_TIMEOUT = defineError({
  slug: "release-build-timeout",
  category: "DEPLOY",
  status: 408,
  title: "Release build timed out",
  suggestion: "Try again or check the build logs in Studio",
});

export const DEPLOYMENT_VERIFICATION_TIMEOUT = defineError({
  slug: "deployment-verification-timeout",
  category: "DEPLOY",
  status: 408,
  title: "Deployment verification timed out",
  suggestion: "Try again or check the deployment status in Studio",
});

export const PUSH_RECEIPT_MISSING = defineError({
  slug: "push-receipt-missing",
  category: "DEPLOY",
  status: 400,
  title: "Push receipt not found",
  suggestion: "Run: veryfront push --branch main first",
});

/**
 * The push receipt in this directory names a different branch than the one the
 * deploy targets, so the source the deploy would promote was never pushed from
 * here. `veryfront merge` leaves this state when it cannot prove the target
 * branch now holds the pushed source. The detail names both branches and the
 * push that fixes it.
 */
export const PUSH_BRANCH_MISMATCH = defineError({
  slug: "push-branch-mismatch",
  category: "DEPLOY",
  status: 409,
  title: "Latest push is for a different branch",
  suggestion: "Run veryfront push --branch <branch> for the branch you deploy, then deploy again",
});

export const PUSH_CONFLICT = defineError({
  slug: "push-conflict",
  category: "DEPLOY",
  status: 409,
  title: "Push rejected because remote files changed",
  suggestion:
    "Commit or stash local changes, run veryfront pull, reconcile the changes with Git, then push again",
});

export const SYNC_STATE_INVALID = defineError({
  slug: "sync-state-invalid",
  category: "DEPLOY",
  status: 400,
  title: "Local sync metadata is invalid",
  suggestion: "Remove .veryfront/sync-state.json, run veryfront pull, and try again",
});

export const SOURCE_DIGEST_MISMATCH = defineError({
  slug: "source-digest-mismatch",
  category: "DEPLOY",
  status: 409,
  title: "Release source digest mismatch",
  suggestion: "Run veryfront push again to re-upload source files",
});

export const PREVIEW_HOSTNAME_TOO_LONG = defineError({
  slug: "preview-hostname-too-long",
  category: "DEPLOY",
  status: 400,
  title: "Preview hostname too long",
  suggestion: "Use a shorter project slug or branch name",
});

export const BRANCH_NOT_FOUND = defineError({
  slug: "branch-not-found",
  category: "DEPLOY",
  status: 404,
  title: "Branch not found",
  suggestion: "List branches in Studio or push a new one with: veryfront push --branch <name>",
});

/**
 * The local link in `.veryfront/project.json` names a project the control
 * plane will not hand back. The detail never names or identifies an account.
 * When the CLI can look up the signed-in account and the link records the
 * account that wrote it, the detail says whether those are the same account,
 * which tells a project owned by another account apart from one that was
 * deleted. Otherwise the detail names both causes. Reserved for the local
 * link, including a veryfront.json projectSlug that `up` or `push` wrote with
 * it: any other project reference is misdirected by a suggestion to unlink.
 *
 * In an interactive terminal `veryfront up` and `veryfront push` recover by
 * asking whether to link an existing project or create a new one. Everywhere
 * else, including CI, the command fails with this error, and
 * `veryfront link <slug>` or `veryfront unlink` is the remedy.
 */
export const PROJECT_LINK_STALE = defineError({
  slug: "project-link-stale",
  category: "DEPLOY",
  status: 404,
  title: "Linked project not found",
  // The remedy must not name `veryfront up`. Both `up` and `push` raise this,
  // and `up` is not a re-link: it creates the project and then publishes a
  // live Preview deployment (cli/commands/up/command.ts, publish:
  // "live-source"), so prescribing it to a push or CI user performs a deploy
  // they never asked for. `ErrorCreateOptions` carries no suggestion override,
  // so one static string serves every raise site, and the signed-in account
  // goes in the detail instead. `veryfront link` only rewrites the link, and
  // `veryfront unlink` removes both the link and the veryfront.json slug `up`
  // and `push` wrote with it (that slug outranks the link, so removing the
  // link alone would leave push looking up the dead slug again). A bare push
  // in an unlinked folder creates a project only after a yes at the terminal;
  // where no one can answer (CI, --json, agents), `push --project <new-slug>`
  // in the unlinked folder creates the named project without asking, and
  // `link` then records it. Before the unlink, the link's project id still
  // outranks --project, so the unlink comes first on both paths.
  suggestion:
    "Run veryfront link <slug> to link this directory to one of your projects. To create a new project instead, run veryfront unlink, then veryfront push, or, without a terminal (CI, --json), veryfront push --project <new-slug> followed by veryfront link <new-slug>",
  exitCode: 1,
});

/**
 * The project's configuration file uses a construct Veryfront Cloud's
 * configuration evaluator can never accept, so the release would answer 500 to
 * every request. Raised before a release is created; the detail names the file,
 * the change that makes the project deployable, and the line when the evaluator
 * located the construct it refused.
 */
export const CONFIG_NOT_DEPLOYABLE = defineError({
  slug: "config-not-deployable",
  category: "DEPLOY",
  status: 400,
  title: "Configuration cannot be deployed to Veryfront Cloud",
  suggestion:
    "Veryfront Cloud reads veryfront.config.ts as data: keep it to literals and the veryfront configuration helpers",
  exitCode: 2,
});

/**
 * The project slug the CLI tried to create is already in use. Project slugs are
 * unique across Veryfront, so another account often already owns the slug of a
 * common folder name. The detail names the slug and the fix for the command that
 * raised it.
 */
export const PROJECT_SLUG_TAKEN = defineError({
  slug: "project-slug-taken",
  category: "DEPLOY",
  status: 409,
  title: "Project slug already in use",
  suggestion:
    "Choose a slug no other project uses, then run the command again. With veryfront up, pass --name <name>",
  exitCode: 1,
});

/** Registry fragment for DEPLOY errors (slug → definition). */
export const DEPLOY_REGISTRY = {
  "config-not-deployable": CONFIG_NOT_DEPLOYABLE,
  "deployment-error": DEPLOYMENT_ERROR,
  "platform-error": PLATFORM_ERROR,
  "env-var-missing": ENV_VAR_MISSING,
  "production-build-required": PRODUCTION_BUILD_REQUIRED,
  "environment-not-found": ENVIRONMENT_NOT_FOUND,
  "environment-not-routable": ENVIRONMENT_NOT_ROUTABLE,
  "preview-deployment-not-allowed": PREVIEW_DEPLOYMENT_NOT_ALLOWED,
  "release-missing-version": RELEASE_MISSING_VERSION,
  "release-build-timeout": RELEASE_BUILD_TIMEOUT,
  "deployment-verification-timeout": DEPLOYMENT_VERIFICATION_TIMEOUT,
  "push-receipt-missing": PUSH_RECEIPT_MISSING,
  "push-branch-mismatch": PUSH_BRANCH_MISMATCH,
  "push-conflict": PUSH_CONFLICT,
  "sync-state-invalid": SYNC_STATE_INVALID,
  "source-digest-mismatch": SOURCE_DIGEST_MISMATCH,
  "preview-hostname-too-long": PREVIEW_HOSTNAME_TOO_LONG,
  "branch-not-found": BRANCH_NOT_FOUND,
  "project-link-stale": PROJECT_LINK_STALE,
  "project-slug-taken": PROJECT_SLUG_TAKEN,
} as const;
