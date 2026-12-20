import { saveSharedProjectAssociation } from "../../shared/project-link.ts";
import { defineSchema, lazySchema } from "veryfront/schemas";
import type { InferSchema } from "veryfront/extensions/schema";
import { cliLogger, exitProcessAfterOutput, isVerbose } from "#cli/utils";
import { cwd } from "veryfront/platform";
import { createFileSystem } from "veryfront/platform";
import { brand, createNoopSpinner, dim } from "#cli/ui";
import { ensureAuthenticated, isApiKeyIdentity } from "../../auth/index.ts";
import { type EnvironmentConfig, getEnvironmentConfig } from "veryfront/config";
import { createSpinner } from "#cli/ui";
import { isTTY, promptUser } from "#cli/utils";
import { logInfo, logSuccess, logWarning } from "#cli/utils";
import { CommonArgs, createArgParser } from "#cli/shared/args";
import {
  type ApiClient,
  createApiClient,
  type ProjectReferenceSource,
  resolveConfigWithAuthDetails,
  type ResolvedConfig,
} from "#cli/shared/config";
import { ProjectSlugConflictError, reserveProjectSlug } from "#cli/shared/reserve-slug";
import { normalizeProjectSlug } from "#cli/shared/slug";
import {
  inferProjectSlugFromDirectory,
  isLocalLinkReference,
  projectApiReference,
  resolveOrCreateProject,
  slugConflictAction,
} from "#cli/shared/project-resolution";
import {
  describeAccount,
  listReachableAccounts,
  lookupProjectAccount,
  namesAccount,
  ownAccount,
  type ProjectAccount,
} from "../../shared/project-account.ts";
import { offerStaleLinkRecovery } from "../../shared/stale-link-recovery.ts";
import { getProjectTarget } from "../../shared/deployment-provenance.ts";
import {
  createDeployProject,
  type DeployEvent,
  type DeployPlan,
  type DeployProject,
  type DeployProjectOutcome,
  LIVE_PREVIEW_ENVIRONMENT,
} from "../../shared/deployment/deploy-project.ts";
import { deployProgressText, initialDeployProgressText } from "../../shared/deployment/progress.ts";
import { buildStudioUrl } from "../studio/command.ts";
import { isInteractive } from "../../shared/interactive.ts";
import { createStreamErrorResult, isJsonMode, streamJsonLine } from "../../shared/json-output.ts";
import {
  AUTHENTICATION_REQUIRED,
  DEPLOYMENT_ERROR,
  INVALID_ARGUMENT,
  PROJECT_SLUG_TAKEN,
  PROJECT_SOURCE_EMPTY,
  VeryfrontError,
} from "veryfront/errors";

export const getUpArgsSchema = defineSchema((v) =>
  v.object({
    projectDir: v.string().optional(),
    name: v.string()
      .regex(/[a-z0-9]/i, "--name must contain at least one letter (a to z) or digit")
      .optional(),
    force: v.boolean().default(false),
    dryRun: v.boolean().default(false),
    account: v.string().optional(),
    adoptNewDeps: v.boolean().default(false),
  })
);

export const UpArgsSchema = lazySchema(getUpArgsSchema);

export type UpOptions = InferSchema<ReturnType<typeof getUpArgsSchema>>;

export const parseUpArgs = createArgParser(UpArgsSchema, {
  projectDir: CommonArgs.projectDir,
  name: { keys: ["name"], type: "string" },
  force: CommonArgs.force,
  dryRun: CommonArgs.dryRun,
  account: { keys: ["account"], type: "string" },
  adoptNewDeps: { keys: ["adopt-new-deps"], type: "boolean" },
});

type ProjectContext =
  | { type: "empty" }
  | { type: "has-project"; config: ResolvedConfig; source: ProjectReferenceSource }
  | { type: "has-code"; config: ResolvedConfig; suggestedSlug: string };

async function analyzeDirectory(
  projectDir: string,
  env: EnvironmentConfig,
): Promise<ProjectContext> {
  const fs = createFileSystem();

  const resolved = await resolveConfigWithAuthDetails(projectDir, env);
  if (resolved.projectReferenceSource.kind !== "inferred") {
    return {
      type: "has-project",
      config: resolved.config,
      source: resolved.projectReferenceSource,
    };
  }

  const entries: string[] = [];
  for await (const entry of fs.readDir(projectDir)) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    entries.push(entry.name);
  }

  const hasCode = entries.some(
    (name) =>
      name === "package.json" ||
      name === "deno.json" ||
      name === "app" ||
      name === "src" ||
      name.endsWith(".tsx") ||
      name.endsWith(".ts") ||
      name.endsWith(".jsx") ||
      name.endsWith(".js"),
  );

  if (!hasCode) return { type: "empty" };

  return {
    type: "has-code",
    config: resolved.config,
    suggestedSlug: await inferProjectSlugFromDirectory(projectDir),
  };
}

export interface UpDependencies {
  /** Deploy Execution override for tests; production uses createDeployProject(). */
  deployProject?: DeployProject;
  /**
   * Whether a person can answer a question right now. Production asks only in
   * an interactive terminal; tests stand in for that terminal.
   */
  canPrompt?: () => boolean;
  /** Reads one answer from that person; production uses promptUser(). */
  prompt?: (question: string) => Promise<string>;
}

/**
 * Actions `up` reports for a dry run, derived from the Deploy Execution plan.
 *
 * `up` only ever targets Preview, which renders the latest push to main live:
 * it creates no release and no deployment. The final action keeps its
 * established `deploy-preview` name so JSON consumers do not break.
 */
function plannedUpActions(plan: DeployPlan): string[] {
  return [
    ...(plan.plannedActions.includes("create-project") ? ["create-project"] : []),
    ...(plan.plannedActions.includes("push-source") ? ["push-source"] : []),
    "deploy-preview",
  ];
}

/**
 * The same plan in prose, for the humans `--dry-run` exists to inform.
 *
 * A dry run that only says it finished cannot be read before the real run, so
 * it names the project it resolved and every action the apply would take.
 * The name comes from the plan, not from the local link: a project renamed
 * after it was linked still resolves by id, and the plan carries the slug the
 * apply would actually target.
 * It never predicts a preview URL: `up` prints URLs it has verified, and the
 * hostname of a deployment that does not exist yet is not one of them.
 */
function formatUpDryRunPlan(plan: DeployPlan): string {
  const actions = [
    ...(plan.plannedActions.includes("create-project") ? ["create the project"] : []),
    ...(plan.plannedActions.includes("push-source") ? [`push source to "${plan.branch}"`] : []),
    `serve "${plan.branch}" on "${plan.environment}"`,
  ];
  return `Would ${joinActions(actions)} for project ${plan.projectSlug}`;
}

function joinActions(actions: string[]): string {
  if (actions.length <= 2) return actions.join(" and ");
  return `${actions.slice(0, -1).join(", ")}, and ${actions[actions.length - 1]}`;
}

/**
 * Spinner text for `up`. Deploy Execution labels target and source checks as
 * "Building release...", and `up` builds no release.
 */
function upProgressText(
  event: Extract<DeployEvent, { kind: "step" }>,
  verbose: boolean,
): string | null {
  if (
    !verbose && event.phase === "started" &&
    (event.step === "resolve-target" || event.step === "verify-source")
  ) {
    return "Verifying source...";
  }
  return deployProgressText(event, LIVE_PREVIEW_ENVIRONMENT, verbose);
}

/**
 * The error `up` raises when publishing Preview fails.
 *
 * It keeps the classification of a registry error, so the operator sees its
 * slug and suggestion rather than `unknown-error`. Anything unclassified
 * becomes a deployment error. When earlier steps already changed the cloud,
 * the detail says so: a user who reads a bare failure retries by hand and can
 * create a duplicate project.
 */
function describeUpFailure(
  error: unknown,
  progress: { projectSlug: string; projectCreated: boolean; sourceUploaded: boolean },
): VeryfrontError {
  const reason = error instanceof VeryfrontError
    ? error.detail ?? error.message
    : error instanceof Error
    ? error.message
    : String(error);

  const completed: string[] = [];
  if (progress.projectCreated) {
    completed.push(`project ${progress.projectSlug} was created and linked to this directory`);
  }
  if (progress.sourceUploaded) {
    completed.push(`source was uploaded to main of project ${progress.projectSlug}`);
  }
  // Readiness failures already tell the operator to run veryfront up again;
  // repeating it would read as a second, separate instruction.
  const retryNamed = /veryfront up again/i.test(reason);
  const partial = completed.length === 0
    ? ""
    : ` Completed before the failure: ${completed.join("; ")}.${
      retryNamed
        ? " Rerunning veryfront up reuses the linked project and does not create another."
        : " Run veryfront up again to retry. It reuses the linked project and does not create another."
    }`;
  const sentence = partial && !/[.!?]$/.test(reason) ? `${reason}.` : reason;
  const detail = `Preview publish failed: ${sentence}${partial}`;

  if (error instanceof VeryfrontError) {
    return new VeryfrontError(detail, {
      slug: error.slug,
      category: error.category,
      status: error.status,
      title: error.title,
      suggestion: error.suggestion,
      exitCode: error.exitCode,
      detail,
      context: error.context,
      cause: error,
    });
  }
  return DEPLOYMENT_ERROR.create({
    detail,
    cause: error instanceof Error ? error : undefined,
  });
}

/**
 * Name the account of the project `up` is about to push to, and make sure it
 * is one `up` may push to (veryfront-issue-inbox#5667).
 *
 * A credential can reach projects in several accounts, and a slug from the
 * environment or a config file names a project in any of them. A project in
 * the caller's own account (where `up` creates projects) and the project this
 * directory's own link names are pushed to as before. Any other needs the
 * account named with --account, or a yes from a person. --force never stands
 * in for either: it accepts an inferred name, not someone else's project.
 *
 * Returns the project's account, or null when the API reports none.
 */
interface ProjectAccountCheckOptions {
  account?: string;
  dryRun: boolean;
  jsonOutput: boolean;
  canPrompt: () => boolean;
  prompt: (question: string) => Promise<string>;
}

async function checkProjectAccount(
  config: ResolvedConfig,
  source: ProjectReferenceSource,
  options: ProjectAccountCheckOptions,
): Promise<ProjectAccount | null> {
  const client = createApiClient(config);
  const guarded = !isLocalLinkReference(source);
  const found = await findProjectAccount(client, config, guarded);
  // An unknown project is Deploy Execution's to report.
  if (!found?.account) return null;
  const { project, account } = found;
  if (!options.jsonOutput) {
    logInfo(`Project ${project.slug} in account ${describeAccount(account)}`);
  }
  if (!guarded) return account;

  if (options.account) {
    await requireNamedAccount(client, options.account, project.slug, account);
    return account;
  }
  const accounts = await listReachableAccounts(client).catch(() => []);
  if (ownAccount(accounts)?.id === account.id) return account;
  await confirmOtherAccount(project.slug, account, source, options);
  return account;
}

/**
 * The project and account the config names. A failed lookup of the
 * directory's own link yields null, since its account only adds context;
 * any other reference cannot be pushed to unchecked.
 */
async function findProjectAccount(
  client: ApiClient,
  config: ResolvedConfig,
  guarded: boolean,
): Promise<Awaited<ReturnType<typeof lookupProjectAccount>>> {
  try {
    return await lookupProjectAccount(client, projectApiReference(config));
  } catch (error) {
    if (!guarded) return null;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not check which account project "${config.projectSlug}" belongs to: ${reason}`,
      { cause: error },
    );
  }
}

/** Refuse unless `value` (--account) names the project's own account. */
async function requireNamedAccount(
  client: ApiClient,
  value: string,
  projectSlug: string,
  account: ProjectAccount,
): Promise<void> {
  if (await namesAccount(client, value, account).catch(() => false)) return;
  throw INVALID_ARGUMENT.create({
    detail: `Project "${projectSlug}" belongs to account ${describeAccount(account)}, ` +
      `not to --account ${value}. Nothing was pushed.`,
    context: { projectSlug, accountId: account.id, account: value },
  });
}

/**
 * A project outside the caller's own account: a dry run warns, a person is
 * asked, and anything else is refused.
 */
async function confirmOtherAccount(
  projectSlug: string,
  account: ProjectAccount,
  source: ProjectReferenceSource,
  options: ProjectAccountCheckOptions,
): Promise<void> {
  const named = describeAccount(account);
  const refusal = `Project "${projectSlug}" (from ${source.name}) belongs to account ${named}, ` +
    `not to your own account. Run veryfront up --account ${account.id} to push to it, or ${
      slugConflictAction(source).replace(/^./, (c) => c.toLowerCase())
    } to create a new project instead.`;
  if (options.dryRun) {
    if (!options.jsonOutput) logWarning(`${refusal} A real run asks first.`);
    return;
  }
  if (!options.jsonOutput && options.canPrompt()) {
    const answer = await options.prompt(
      `Project "${projectSlug}" belongs to account ${named}, not to your own account. ` +
        "Push this folder to its main branch? [y/N]",
    );
    if (/^y(es)?$/i.test(answer.trim())) return;
  }
  throw INVALID_ARGUMENT.create({
    detail: `${refusal} Nothing was pushed.`,
    context: { projectSlug, accountId: account.id, source: source.kind },
  });
}

export async function upCommand(
  options: Partial<UpOptions> = {},
  env: EnvironmentConfig = getEnvironmentConfig(),
  dependencies: UpDependencies = {},
): Promise<void> {
  const { projectDir = cwd(), force = false, dryRun = false, adoptNewDeps = false } = options;
  const jsonOutput = isJsonMode();

  const userInfo = await ensureAuthenticated(env, projectDir);
  if (!userInfo) {
    if (jsonOutput) {
      const message = "Not authenticated. Set VERYFRONT_API_KEY or run veryfront login.";
      const authError = AUTHENTICATION_REQUIRED.create({ detail: message });
      streamJsonLine(
        createStreamErrorResult({
          code: "RUNTIME_ERROR",
          slug: authError.slug,
          message,
        }),
      );
    }
    return exitProcessAfterOutput(1);
  }
  // An API key belongs to a project, not a person, so it records no account.
  const signedInAccountId = isApiKeyIdentity(userInfo) ? null : userInfo.id;

  const spinner = jsonOutput ? createNoopSpinner() : createSpinner("Analyzing project...");
  const context = await analyzeDirectory(projectDir, env);
  spinner.stop();

  if (context.type === "empty") {
    if (jsonOutput) {
      const message = "This folder is empty. Add project files or run veryfront init.";
      const sourceError = PROJECT_SOURCE_EMPTY.create({ detail: message });
      streamJsonLine(
        createStreamErrorResult({
          code: "RUNTIME_ERROR",
          slug: sourceError.slug,
          message,
        }),
      );
    } else {
      logWarning("This folder is empty.");
      console.log();
      cliLogger.info("To get started, create your app files or run:");
      cliLogger.info(`  ${brand("veryfront init")}`);
      console.log();
    }
    return exitProcessAfterOutput(1);
  }

  let projectSlug: string;
  let projectCreated = false;
  let projectAccount: ProjectAccount | null = null;

  if (context.type === "has-project") {
    projectSlug = context.config.projectSlug;
    projectAccount = await checkProjectAccount(context.config, context.source, {
      account: options.account,
      dryRun,
      jsonOutput,
      canPrompt: dependencies.canPrompt ?? (() => isInteractive() && isTTY()),
      prompt: dependencies.prompt ?? promptUser,
    });
  } else {
    if (!jsonOutput) {
      console.log();
      console.log("  Creating project...");
    }

    let projectName = options.name?.trim() || undefined;
    let slug = projectName ? normalizeProjectSlug(projectName) : context.suggestedSlug;

    if (!projectName && !jsonOutput && isInteractive() && isTTY() && !force) {
      const response = await promptUser(`Project name [${slug}]:`);
      const trimmed = response.trim();
      if (trimmed) {
        projectName = trimmed;
        slug = normalizeProjectSlug(trimmed);
      }
    }

    const projectSpinner = dryRun || jsonOutput
      ? createNoopSpinner()
      : createSpinner(`Creating project "${slug}"...`);

    try {
      if (!dryRun && !context.config.apiToken) {
        projectSpinner.stop();
        throw new Error("Not authenticated");
      }

      const outcome = await resolveOrCreateProject({
        projectDir,
        config: { ...context.config, projectSlug: slug },
        source: { kind: "inferred", name: "project files" },
        client: {
          getProject: (reference) =>
            getProjectTarget(
              createApiClient({ ...context.config, projectSlug: slug }),
              reference,
            ),
          reserveSlug: async (reserveSlug, options) => {
            const reserved = await reserveProjectSlug(
              reserveSlug,
              context.config.apiToken,
              env,
              context.config.apiUrl,
              { ...options, ...(projectName ? { name: projectName } : {}) },
            );
            return { slug: reserved.slug, projectId: reserved.projectId };
          },
        },
        allowAlternativeSlug: false,
        dryRun,
        // up exists to create the project for this folder.
        inferredProject: "create",
        // The link records who made it, so a later stale link can tell a
        // project another account owns from one that was deleted.
        linkAccountId: () => Promise.resolve(signedInAccountId),
      });
      projectSpinner.stop();

      if (outcome.kind === "planned-create") {
        if (!jsonOutput) cliLogger.info(dim(`Would create project: ${outcome.plannedSlug}`));
        slug = outcome.plannedSlug;
      } else {
        slug = outcome.project.slug;
        projectCreated = true;
        if (!dryRun) await saveSharedProjectAssociation(projectDir, slug, context.config.apiUrl);
        if (!jsonOutput) logSuccess(`Created project ${slug}`);
      }
    } catch (error) {
      projectSpinner.stop();
      if (error instanceof ProjectSlugConflictError) {
        throw PROJECT_SLUG_TAKEN.create({
          detail:
            `${error.message} Project slugs are unique across Veryfront. Run veryfront up --name <name> to create the project under a different name.`,
          context: { projectSlug: error.slug },
          cause: error,
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Project creation failed: ${message}`, { cause: error });
    }

    projectSlug = slug;
  }

  // A blank separator is written straight to stdout: routed through the logger
  // it renders as a status glyph with no message.
  if (!jsonOutput) console.log();

  // Deploy Execution owns the rest: the bootstrap push, the source check, and
  // the readiness probe behind the URL printed below. Preview renders the
  // latest push to main live and refuses deployments, so up publishes live
  // source and creates no release.
  const verbose = isVerbose();
  let progressText = initialDeployProgressText(verbose);
  const deploySpinner = jsonOutput ? createNoopSpinner() : createSpinner(progressText);
  const warnings: Array<Extract<DeployEvent, { kind: "warning" }>> = [];
  let sourceUploaded = false;
  let outcome: DeployProjectOutcome;

  try {
    outcome = await (dependencies.deployProject ?? createDeployProject()).execute({
      projectDir,
      branch: "main",
      environment: LIVE_PREVIEW_ENVIRONMENT,
      publish: "live-source",
      mode: dryRun ? "dry-run" : "apply",
      // A dry run creates and links nothing above, so Deploy Execution still
      // sees the folder name. up owns that project, so it may plan it.
      inferredProject: "create",
      // up publishes what is on disk, so a receipt that no longer describes
      // this directory is refreshed rather than refused: refusing would leave
      // the preview serving source the operator already replaced.
      source: {
        kind: "ensure-pushed",
        refreshStaleSource: true,
        // The refresh push cannot ask, so accepting a dependency the resolver
        // added or moved takes the operator's explicit flag.
        ...(adoptNewDeps ? { adoptNewDeps: true } : {}),
      },
    }, {
      onEvent(event) {
        if (event.kind === "warning") {
          warnings.push(event);
          return;
        }
        if (event.step === "push-source" && event.phase === "completed" && !dryRun) {
          sourceUploaded = true;
        }
        // A dry run resolves the target and stops. Narrating the steps of an
        // apply it never performs told users it was "Building release...".
        if (dryRun) return;
        const next = upProgressText(event, verbose);
        if (!next || next === progressText) return;
        progressText = next;
        deploySpinner.update(next);
      },
    });
  } catch (error) {
    deploySpinner.stop();
    const recovery = await offerStaleLinkRecovery(error, {
      projectDir,
      config: context.type === "has-project" ? context.config : null,
      sourceUploaded,
      unattended: jsonOutput || dryRun || force,
    }, {
      canPrompt: dependencies.canPrompt ?? (() => isInteractive() && isTTY()),
      prompt: dependencies.prompt ?? promptUser,
      accountId: signedInAccountId,
    });
    if (recovery === "linked") return;
    if (recovery === "unlinked") {
      console.log();
      // The rerun creates a project for the unlinked folder. Recovery is
      // offered once per invocation, so it never asks again.
      return await upCommand(options, env, { ...dependencies, canPrompt: () => false });
    }
    throw describeUpFailure(error, { projectSlug, projectCreated, sourceUploaded });
  }
  deploySpinner.stop();

  if (outcome.kind === "dry-run") {
    if (jsonOutput) {
      streamJsonLine({
        type: "result",
        success: true,
        data: {
          projectSlug,
          ...(projectAccount ? { account: projectAccount } : {}),
          dryRun: true,
          plannedActions: plannedUpActions(outcome.plan),
        },
      });
    } else {
      logInfo(formatUpDryRunPlan(outcome.plan));
      logSuccess("Dry run complete");
    }
    return;
  }

  if (outcome.kind !== "live-source") {
    throw DEPLOYMENT_ERROR.create({
      detail: `Preview publish did not complete: unexpected outcome "${outcome.kind}".`,
    });
  }

  const result = outcome.result;
  const studioUrl = buildStudioUrl(
    result.projectSlug,
    { branch: result.branch },
    context.config.apiUrl,
  );

  if (jsonOutput) {
    streamJsonLine({
      type: "result",
      success: true,
      data: {
        projectSlug: result.projectSlug,
        ...(projectAccount ? { account: projectAccount } : {}),
        dryRun: false,
        studioUrl,
        previewUrl: result.url,
        // "gated" means only the access gate answered: the app itself was
        // never observed serving, which automation must be able to see.
        urlVerification: result.urlVerification,
        // Only "confirmed" means Preview served the source just pushed.
        sourceMatch: result.sourceMatch,
        warnings: warnings.map(({ code, message }) => ({ code, message })),
        nextCommand: "veryfront deploy",
      },
    });
    return;
  }

  // Only a confirmed source match may claim the new code is live.
  logSuccess(`Pushed ${result.projectSlug} to Preview`);
  console.log();
  console.log(`  Studio:  ${brand(studioUrl)}`);
  console.log(`  Preview: ${brand(result.url)}`);
  if (result.sourceMatch === "confirmed") {
    console.log(`  ${dim("Preview serves the pushed source.")}`);
  } else if (result.sourceMatch === "unconfirmed") {
    console.log(
      `  ${
        dim(
          "Preview URL responds, but the pushed source is not confirmed yet; it may take a moment to appear.",
        )
      }`,
    );
  } else if (result.urlVerification === "responded") {
    console.log(`  ${dim("Preview URL responds; new source may take a moment to appear.")}`);
  }
  console.log();
  console.log(`  Deploy:  ${brand("veryfront deploy")}`);
  console.log();
  for (const warning of warnings) logWarning(warning.message);
}
