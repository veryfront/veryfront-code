import {
  type EnvironmentConfig,
  findHostedConfigIncompatibility,
  findVeryfrontConfigFile,
  formatHostedConfigIncompatibility,
  getConfig,
  getEnvironmentConfig,
} from "veryfront/config";
import { runtime } from "#cli/runtime-adapter";
import {
  createFileSystem,
  isNotFoundError,
  SOURCE_SNAPSHOT_HEADER,
} from "veryfront/internal/platform";
import { join, relative, resolve } from "veryfront/internal/platform/path";
import { isRSCEnabled, isWithinDirectory, normalizePath } from "veryfront/internal/utils";
import {
  HOSTED_ENVIRONMENT_NAMES,
  isHostedEnvironmentName,
  parseProjectDomain,
} from "veryfront/server";
import {
  describeReadyReleaseAssetManifestRejection,
  hasUseClientDirective,
  isSafeBoundedText,
  parseReadyReleaseAssetManifestResponse,
  readUntrustedOwnDataProperty,
  type ReadyReleaseAssetManifestResponse,
  type ReleaseAssetManifestResponse,
  routeForPage,
} from "veryfront/internal/release-assets";
import {
  CONFIG_NOT_DEPLOYABLE,
  DEPLOYMENT_ERROR,
  ENVIRONMENT_NOT_FOUND,
  ENVIRONMENT_NOT_ROUTABLE,
  INVALID_ARGUMENT,
  PREVIEW_DEPLOYMENT_NOT_ALLOWED,
  PROJECT_SLUG_TAKEN,
  RELEASE_MISSING_VERSION,
  SOURCE_DIGEST_MISMATCH,
  VeryfrontError,
} from "veryfront/internal/errors";
import {
  computeSourceDigest,
  type GitSource,
  normalizeControlPlane,
  type ProjectTarget,
  PUSH_RECEIPT_RELATIVE_PATH,
  type PushReceipt,
  readPushReceipt,
  resolveGitSource,
  validatePushReceipt,
} from "../deployment-provenance.ts";
import { normalizeProjectSlug } from "../slug.ts";
import { ProjectSlugConflictError, reserveProjectSlug } from "../reserve-slug.ts";
import { readProjectLink } from "../project-link.ts";
import type { SignedInAccount } from "../signed-in-account.ts";
import { describeRelinkNextStep } from "../project-relink.ts";
import {
  getErrorStatus,
  inferProjectSlugFromDirectory,
  type InferredProjectPolicy,
  isLocalLinkReference,
  projectApiReference,
  ProjectReferenceNotFoundError,
  type ProjectResolutionClient,
  type ProjectResolutionOutcome,
  resolveOrCreateProject,
  shouldPersistProjectLink,
  slugConflictAction,
  staleProjectLinkError,
  UnlinkedProjectError,
  unlinkedProjectMessage,
} from "../project-resolution.ts";
import {
  isRetryableApiReadError,
  type ProjectReferenceSource,
  resolveConfigWithAuth,
  resolveConfigWithAuthDetails,
  type ResolvedConfig,
} from "../config.ts";
import { capturePushSourceDigest, pushCommand } from "../../commands/push/index.ts";
import {
  createHttpDeployControlPlane,
  type DeployControlPlane,
  type DeployDeployment,
  type DeployEnvironment,
  type DeploymentRoutingConvergence,
  type DeployProjectRecord,
  type DeployRelease,
  type EnvironmentAccessTarget,
} from "./control-plane.ts";
import { DEPENDENCY_LOCKFILE_PATH, serverOwnedOmittedSourceDigest } from "./server-owned-source.ts";
import type { DeployResult, LiveSourceResult, SourceMatch } from "./result.ts";
import { veryfrontApiCredentialEnvName } from "veryfront/utils/env-loader";

export interface DeployProjectRequest {
  projectDir: string;
  /**
   * Explicit project reference for callers that target a project by slug
   * (for example MCP tools). Takes precedence over receipt, link, and
   * inference, and never persists a local project link. Requires
   * `source: { kind: "already-pushed" }` — a request-scoped deploy never
   * pushes local sources on the caller's behalf.
   */
  projectSlug?: string;
  /**
   * How a project reference inferred from the folder or package name is
   * settled: `"create"` (only `veryfront up`, which exists to create the
   * project), a confirmation callback (an interactive `veryfront deploy`), or
   * unset to refuse with the unlinked-folder error.
   */
  inferredProject?: InferredProjectPolicy;
  branch?: string;
  environment: string;
  releaseName?: string;
  /**
   * How the source reaches the environment.
   *
   * `"deployment"` (the default) builds a release and deploys it. Veryfront's
   * managed Preview environment refuses that: it renders the latest source on
   * main directly, so a deployment request fails fast with
   * `preview-deployment-not-allowed` before anything is pushed or built.
   *
   * `"live-source"` publishes to Preview the way it actually works: push the
   * branch, verify the pushed source, then probe the Preview URL. It creates
   * no release and no deployment, and only accepts the Preview environment.
   */
  publish?: "deployment" | "live-source";
  mode: "apply" | "dry-run";
  source:
    | {
      kind: "ensure-pushed";
      /**
       * Push the working tree again when it no longer matches the receipt,
       * whether the difference is uncommitted edits or commits made since the
       * push. A receipt for another control plane, project, or branch is still
       * refused: it describes an upload this deploy never targets. So is a
       * moved HEAD behind a receipt that recorded no pushed paths, because the
       * push could not tell which files those commits deleted.
       *
       * Only a command whose job is to publish what is on disk may do this.
       * `veryfront up` does: it exists to make the current directory live, so
       * refusing there would strand the operator on an upload they replaced.
       * `veryfront deploy` promotes a reviewed push, and CI runs it after an
       * explicit `veryfront push`, so an accidentally dirty checkout must fail
       * rather than upload unreviewed bytes to an environment. Left off, a
       * stale source reaches {@link validatePushReceipt} as a refusal.
       */
      refreshStaleSource?: boolean;
    }
    | {
      kind: "already-pushed";
      /**
       * Verify that the receipt still describes this directory, without
       * pushing.
       *
       * "Do not push" is not "do not verify". A caller that pushed this
       * directory itself still owns its source, so the working tree remains
       * evidence about the upload and the stale-source gate must run.
       * Promoting a project named by slug is the opposite case: the directory
       * is unrelated to that project by construction, so its edits say nothing
       * about what was pushed and must not refuse the promotion.
       */
      verifyLocalSource?: boolean;
    };
}

export interface DeployPollingPolicy {
  assetManifestPollIntervalMs?: number;
  assetManifestTimeoutMs?: number;
  environmentPollIntervalMs?: number;
  environmentTimeoutMs?: number;
  /** How long `up` waits for Preview to serve the pushed source. */
  sourceMatchTimeoutMs?: number;
}

export type DeployStepName =
  | "resolve-config"
  | "push-source"
  | "resolve-target"
  | "verify-source"
  | "create-release"
  | "verify-release-source"
  | "wait-release-assets"
  | "create-deployment"
  | "verify-deployment"
  | "wait-environment-url";

export type DeployEvent =
  | {
    kind: "step";
    step: DeployStepName;
    phase: "started" | "completed";
  }
  | {
    kind: "warning";
    code: "routing-convergence-unconfirmed" | "environment-url-unverified";
    message: string;
  };

export interface DeployObserver {
  onEvent(event: DeployEvent): void | Promise<void>;
}

export interface DeployPlan {
  branch: string;
  projectId: string | null;
  projectSlug: string;
  environment: string;
  environmentId: string | null;
  controlPlane: string;
  plannedActions: Array<"create-project" | "push-source" | "create-release" | "deploy">;
}

export type DeployProjectOutcome =
  | { kind: "deployed"; result: DeployResult }
  | { kind: "live-source"; result: LiveSourceResult }
  | { kind: "dry-run"; plan: DeployPlan };

export interface DeployProject {
  execute(
    request: DeployProjectRequest,
    observer?: DeployObserver,
  ): Promise<DeployProjectOutcome>;
}

interface DeploymentVerification {
  projectId: string;
  projectSlug: string;
  environmentId: string;
  environmentName: string;
  releaseId: string;
  releaseVersion: string;
  deploymentId: string;
  commitSha: string | null;
  sourceDigest: string;
}

interface ReleaseSourceVerification {
  projectId: string;
  releaseId: string;
  releaseVersion: string;
  commitSha: string | null;
  sourceDigest: string;
}

interface ReleaseSourceExpectation {
  projectId: string;
  releaseId: string;
  commitSha: string | null;
  sourceDigest: string;
  releaseName?: string;
}

interface DeploymentExpectation {
  projectId: string;
  projectSlug: string;
  environmentId: string;
  environmentName: string;
  releaseId: string;
  deploymentId: string;
  commitSha: string | null;
  sourceDigest: string;
  releaseName?: string;
}

interface VerificationRetryOptions {
  attempts?: number;
  delayMs?: number;
}

interface DeploymentVerificationOptions extends VerificationRetryOptions {
  releaseSource?: VerificationRetryOptions;
  verifiedRelease?: ReleaseSourceVerification;
}

/** The managed environment that renders main live and accepts no deployments. */
export const LIVE_PREVIEW_ENVIRONMENT = "preview";

/** Whether a requested environment name targets the managed Preview environment. */
export function isLivePreviewEnvironmentName(name: string): boolean {
  return name.trim().toLowerCase() === LIVE_PREVIEW_ENVIRONMENT;
}

/**
 * The API's refusal of a Preview deployment, classified.
 *
 * The CLI refuses a Preview deployment by name before any work, but the API
 * also quarantines legacy environments that only look like Preview. Without
 * this, that refusal reaches the operator as an unclassified error.
 */
function classifyPreviewDeploymentRefusal(error: unknown, environmentName: string): unknown {
  if (error instanceof VeryfrontError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (!/deployments to preview environments are not allowed/i.test(message)) return error;
  return PREVIEW_DEPLOYMENT_NOT_ALLOWED.create({
    detail:
      `Veryfront refused to deploy to environment "${environmentName}" because it is managed as Preview, which renders the latest push to main and accepts no deployments. ` +
      "Run veryfront push --branch main to update Preview, or deploy to staging or production.",
    context: { environmentName },
    cause: error,
  });
}

const MAX_RELEASE_SOURCE_VERIFICATION_ATTEMPTS = 20;
const MAX_RELEASE_SOURCE_VERIFICATION_DELAY_MS = 500;
const DEFAULT_ENVIRONMENT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_ENVIRONMENT_TIMEOUT_MS = 120_000;
// A hosted asset build of a large project can need more than two minutes.
// Waiting less reports a timeout for a build that may still succeed.
export const DEFAULT_RELEASE_ASSET_MANIFEST_TIMEOUT_MS = 600_000;

async function emit(
  observer: DeployObserver | undefined,
  event: DeployEvent,
): Promise<void> {
  await observer?.onEvent(event);
}

async function step<T>(
  observer: DeployObserver | undefined,
  stepName: DeployStepName,
  operation: () => Promise<T>,
): Promise<T> {
  await emit(observer, { kind: "step", step: stepName, phase: "started" });
  const result = await operation();
  await emit(observer, { kind: "step", step: stepName, phase: "completed" });
  return result;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureProjectLinkedForDeploy(
  projectDir: string,
  env: EnvironmentConfig,
  receipt: PushReceipt | null,
  mode: DeployProjectRequest["mode"],
  controlPlaneFactory: (config: ResolvedConfig) => DeployControlPlane,
  explicitProjectSlug?: string,
  inferredProject?: InferredProjectPolicy,
): Promise<{
  config: ResolvedConfig;
  controlPlane: DeployControlPlane;
  project: ProjectTarget | null;
  plannedProjectSlug: string;
  /** Whether an inferred reference was settled, so the bootstrap push may use it. */
  inferredReferenceSettled: boolean;
}> {
  const details = await resolveConfigWithAuthDetails(projectDir, env);
  const initial = details.config;
  const requestReference = explicitProjectSlug ? normalizeProjectSlug(explicitProjectSlug) : null;
  const projectReferenceSource: ProjectReferenceSource = requestReference
    ? { kind: "argument", name: "--project" }
    : details.projectReferenceSource;
  const isInferredReference = projectReferenceSource.kind === "inferred";
  const projectReference = requestReference ??
    (isInferredReference
      ? normalizeProjectSlug(initial.projectSlug || await inferProjectSlugFromDirectory(projectDir))
      : initial.projectSlug);
  const config = requestReference
    ? { ...initial, projectId: undefined, projectSlug: requestReference }
    : { ...initial, projectSlug: projectReference };
  const controlPlane = controlPlaneFactory(config);

  const suggestedSlug = normalizeProjectSlug(projectReference);
  if (isInferredReference && receipt) {
    throw new Error(
      `The local push receipt is orphaned: ${PUSH_RECEIPT_RELATIVE_PATH} targets project "${receipt.projectSlug}", but deploy inferred "${suggestedSlug}" because there is no explicit config or local project link. Remove the receipt and run veryfront push again, or relink this project before deploying.`,
    );
  }

  const resolutionClient: ProjectResolutionClient = {
    getProject: (reference) => controlPlane.getProject(reference),
    reserveSlug: async (slug, options) => {
      const reserved = await reserveProjectSlug(
        slug,
        initial.apiToken,
        env,
        initial.apiUrl,
        options,
      );
      return { slug: reserved.slug, projectId: reserved.projectId };
    },
  };

  // Looked up at most once, and only for a link this run writes or a stale
  // link it reports.
  let signedIn: Promise<SignedInAccount | null> | undefined;
  const signedInAccount = () =>
    signedIn ??= controlPlane.getSignedInAccount?.() ?? Promise.resolve(null);
  const signedInAccountId = async () => (await signedInAccount())?.id ?? null;

  let outcome: ProjectResolutionOutcome;
  try {
    outcome = await resolveOrCreateProject({
      projectDir,
      config,
      source: projectReferenceSource,
      client: resolutionClient,
      createMissingReference: false,
      dryRun: mode === "dry-run",
      ...(inferredProject ? { inferredProject } : {}),
      linkAccountId: signedInAccountId,
    });
  } catch (error) {
    if (error instanceof UnlinkedProjectError) {
      throw INVALID_ARGUMENT.create({
        detail: unlinkedProjectMessage("deploy"),
        context: { inferredSlug: error.inferredSlug, declined: error.declined },
        cause: error,
      });
    }
    // A confirmed folder name is created under exactly that slug, so a slug
    // another project already holds fails here, as it does for push.
    if (error instanceof ProjectSlugConflictError) {
      throw PROJECT_SLUG_TAKEN.create({
        detail: `${error.message} ${
          slugConflictAction(projectReferenceSource)
        }, then run veryfront deploy again.`,
        context: { projectSlug: error.slug },
        cause: error,
      });
    }
    if (error instanceof ProjectReferenceNotFoundError) {
      // Only the local link owns `.veryfront/project.json`, and that file is
      // what PROJECT_LINK_STALE's title and suggestion talk about. Deploy's
      // reference can come from six other sources (--project, veryfront.json,
      // VERYFRONT_PROJECT_*, module config, environment config, an inferred
      // directory name), none of which the link file has any say over: telling
      // a `--project <typo>` user to delete this directory's correct link and
      // let the next run create a project in its place would fork a duplicate,
      // and a fresh clone with no link at all would be pointed at a file that
      // does not exist.
      // Those sources keep the generic, source-neutral message instead.
      if (isLocalLinkReference(error.source)) {
        throw await staleProjectLinkError(error, projectDir, signedInAccount);
      }
      throw new Error(
        `Project "${projectReference}" was not found. Check the project reference, or remove it and run veryfront up to create a project for this directory.`,
      );
    }
    if (isInferredReference || error instanceof VeryfrontError) throw error;
    throw new Error(
      `Could not check project "${projectReference}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (outcome.kind === "planned-create") {
    const dryRunConfig = { ...initial, projectSlug: outcome.plannedSlug };
    return {
      config: dryRunConfig,
      controlPlane: controlPlaneFactory(dryRunConfig),
      project: null,
      plannedProjectSlug: outcome.plannedSlug,
      inferredReferenceSettled: isInferredReference,
    };
  }

  // A source that never owns the local link keeps its own reference: only the
  // slug is refreshed from the control plane, never the id.
  const resolvedConfig = shouldPersistProjectLink(projectReferenceSource)
    ? outcome.config
    : { ...config, projectSlug: outcome.project.slug };
  return {
    config: resolvedConfig,
    controlPlane: controlPlaneFactory(resolvedConfig),
    project: outcome.project,
    plannedProjectSlug: outcome.project.slug,
    inferredReferenceSettled: isInferredReference,
  };
}

/**
 * How an `ensure-pushed` deploy has to upload the local source, if at all.
 *
 * - `"bootstrap"`: no receipt exists, so there is no remote state to
 *   reconcile against and the first push may write the branch outright.
 * - `"refresh"`: a receipt for *this* deploy target exists but no longer
 *   describes the checkout, so the source is pushed again under the normal
 *   conflict checks.
 * - `"none"`: nothing to push, either because the receipt still describes
 *   the checkout or because deploy must refuse rather than upload.
 */
export type BootstrapPushKind = "none" | "bootstrap" | "refresh" | "refresh-preserving-remote";

/** The deploy target a receipt has to match before it may be refreshed. */
export interface BootstrapPushTarget {
  controlPlane: string;
  branch: string;
  /** Omitted while the project is only planned, so nothing to compare yet. */
  projectId?: string | null;
  projectSlug?: string | null;
}

/**
 * Whether a receipt describes the same place this deploy is about to write.
 *
 * A receipt aimed elsewhere is the evidence {@link validatePushReceipt} needs
 * to refuse the deploy. Pushing over it would overwrite that evidence with a
 * receipt that matches, turning a refusal into a silent redirect, so a
 * mismatched receipt never selects an automatic push.
 */
function receiptTargetsDeploy(receipt: PushReceipt, target: BootstrapPushTarget): boolean {
  if (
    normalizeControlPlane(receipt.controlPlane) !== normalizeControlPlane(target.controlPlane)
  ) {
    return false;
  }
  if (receipt.branch !== target.branch) return false;
  if (target.projectId && receipt.projectId !== target.projectId) return false;
  if (target.projectSlug && receipt.projectSlug !== target.projectSlug) return false;
  return true;
}

/**
 * Whether an `ensure-pushed` deploy has to upload the local source first.
 *
 * Holding a receipt is not evidence that the receipt still describes the
 * working tree. Uncommitted work is the gap no later check can close: it leaves
 * HEAD untouched, so a commit comparison sees a match that is not one, and
 * deploying on it would serve the previous upload while reporting the edited
 * source as live. A recomputed source digest catches that state outright where
 * the receipt carries one; Git cleanliness stands in for older receipts, and a
 * receipt that never proved a clean source or names no commit is refreshed on
 * sight. A caller that asked to refresh therefore publishes what is on disk
 * rather than deploying a stale upload.
 *
 * A receipt for a different control plane, project, or branch describes an
 * upload this deploy never targets. That refusal is checked *before* drift can
 * select a push, because the push would rewrite the receipt it reads, and it
 * still reaches the operator as an error telling them to push, exactly as it
 * does from a clean checkout. A HEAD that has moved off the pushed commit is
 * different: the receipt targets this deploy and merely predates committed
 * work, so a refreshing caller pushes that work the same way it pushes
 * uncommitted edits. Refusing it sent `veryfront up` operators to a separate
 * `veryfront push` before the preview showed what they had committed. The push
 * finds the files those commits deleted by comparing the paths the receipt
 * recorded against the tree, so a receipt written before push recorded paths
 * cannot direct those deletions: it keeps the refusal, and one `veryfront push`
 * replaces it.
 *
 * Only a source that asked for it is refreshed. Without
 * `refreshStaleSource`, a stale receipt selects `"none"` and reaches
 * {@link validatePushReceipt} as a refusal instead, so `veryfront deploy`
 * never uploads committed work behind the operator's back.
 */
function resolveDigestOnlySourceRefresh(
  receipt: PushReceipt,
  local: LocalSourceObservation,
): BootstrapPushKind {
  // A digest-only receipt is the normal provenance for a directory outside
  // Git. Keep it when both sides still have no commit and the recomputed source
  // digest matches. A directory that has since gained a commit holds source the
  // receipt never described, so it is pushed again where the receipt recorded
  // the paths that push needs to find committed deletions. A legacy receipt
  // keeps the earlier policy: unclean refreshes, clean reaches
  // validatePushReceipt as a commit mismatch.
  if (local.gitSource.commitSha !== null) {
    return receipt.localPaths !== undefined || !receipt.clean ? "refresh" : "none";
  }
  if (receipt.localSourceDigest === undefined) return "refresh-preserving-remote";
  if (local.sourceDigest === null) return "refresh";
  return receipt.localSourceDigest === local.sourceDigest ? "none" : "refresh";
}

function resolveMismatchedCommitRefresh(
  receipt: PushReceipt,
  gitSource: LocalSourceObservation["gitSource"],
): BootstrapPushKind {
  // A checkout on another commit holds committed work the push never saw.
  // The caller asked to publish what is on disk, so that work is pushed rather
  // than refused: the receipt it replaces described a commit that is no longer
  // the source. The push learns which files those commits deleted from the
  // paths the receipt recorded, so a receipt without them cannot be refreshed
  // faithfully and still reaches validatePushReceipt as a refusal. A checkout
  // that lost its commit may refresh only when neither cleanliness nor a
  // source digest still proves that receipt.
  if (gitSource.commitSha !== null) {
    return receipt.localPaths === undefined ? "none" : "refresh";
  }
  if (receipt.localSourceDigest !== undefined) return "none";
  return receipt.clean ? "none" : "refresh";
}

function resolveStaleSourceRefresh(
  receipt: PushReceipt,
  local: LocalSourceObservation,
): BootstrapPushKind {
  if (local.gitSource.indeterminate) return "none";
  if (!receipt.commitSha) return resolveDigestOnlySourceRefresh(receipt, local);
  const { gitSource } = local;
  if (gitSource.commitSha !== receipt.commitSha) {
    // A checkout on another commit holds work the push never saw and is pushed
    // again. When the checkout no longer resolves to any commit, a receipt that
    // still proves its source reaches {@link validatePushReceipt} as a refusal,
    // while one that proves nothing about the upload keeps its refresh.
    return resolveMismatchedCommitRefresh(receipt, gitSource);
  }
  // Digests compare the file set push uploads, so where the receipt has one it
  // decides outright: an edit Git cannot see is caught, and a tree dirty only
  // in files no push would upload is left alone.
  if (receipt.localSourceDigest !== undefined) {
    // A digest that could not be recomputed proves nothing, and the gate
    // refuses on it rather than falling back to the weaker Git check. Refresh
    // so the push that follows reports the real read failure, instead of the
    // deploy resolving an unreadable directory by guessing.
    if (local.sourceDigest === null) return "refresh";
    return receipt.localSourceDigest === local.sourceDigest ? "none" : "refresh";
  }
  if (!receipt.clean) return "refresh";
  return gitSource.clean ? "none" : "refresh";
}

/**
 * Refuse the receipt-less first push when the local link was pointed at an
 * existing project by `veryfront link` or the stale-link recovery in `up`.
 *
 * That push writes the branch outright, which is right only for a project this
 * directory created. A linked project has source of its own, so the first
 * upload has to go through `veryfront push` and its remote-conflict checks.
 */
async function refuseBootstrapPushToRelinkedProject(
  projectDir: string,
  project: { id: string; slug: string },
): Promise<void> {
  const link = await readProjectLink(projectDir);
  if (link?.requiresPush !== true || link.projectId !== project.id) return;
  throw DEPLOYMENT_ERROR.create({
    detail: `This directory was linked to ${project.slug}, which already has source of its ` +
      `own, and nothing has been pushed to it from here yet. ${
        describeRelinkNextStep(project.slug)
      }`,
    context: { projectId: project.id, projectSlug: project.slug },
  });
}

export function resolveBootstrapPush(
  receipt: PushReceipt | null,
  source: DeployProjectRequest["source"],
  local: LocalSourceObservation | null,
  target: BootstrapPushTarget,
): BootstrapPushKind {
  if (source.kind !== "ensure-pushed") return "none";
  // A project with no receipt has nothing to refuse and nothing to promote, so
  // its first push is bootstrapped for every ensure-pushed caller.
  if (!receipt) return "bootstrap";
  if (!source.refreshStaleSource || !local) return "none";
  if (!receiptTargetsDeploy(receipt, target)) return "none";
  return resolveStaleSourceRefresh(receipt, local);
}

/**
 * What the working directory says about its source right now.
 *
 * Read once for the refresh decision. The final apply gate reads the tree again
 * immediately before accepting the receipt, so edits made while the deploy is
 * resolving its target cannot promote a stale upload.
 *
 * Each observation scans every source file three times around Git probes, so it is
 * O(project size). A deploy that pushes pays for it more than once: here,
 * inside `pushCommand`, when that push records its receipt, and in the final gate.
 * The reads are what make the proof a proof, and a push already uploads the
 * same bytes, so the scans are not the cost that dominates a deploy. A
 * refresh-enabled deploy pays for this decision read and the final gate read.
 * A normal apply and an already-pushed deploy pay only for the final gate.
 */
export interface LocalSourceObservation {
  gitSource: GitSource;
  /**
   * Digest of the file set `veryfront push` would upload from this directory,
   * or `null` when it could not be computed.
   *
   * Comparing it against a receipt's `localSourceDigest` is direct evidence
   * about the pushed source, so unlike {@link GitSource.clean} it does not
   * inherit Git's blind spot for a file `.gitignore` hides while `.vfignore`
   * does not.
   */
  sourceDigest: string | null;
}

export async function observeLocalSource(
  projectDir: string,
  dependencies: { resolveGitSource?: typeof resolveGitSource } = {},
): Promise<LocalSourceObservation> {
  const readGitSource = dependencies.resolveGitSource ?? resolveGitSource;
  // Bracket two matching source scans with Git probes. Git fences committed
  // and visible worktree changes, while the repeated digest also catches a
  // supported file hidden by .gitignore changing during either Git command.
  const firstGit = await readGitSource(projectDir);
  const firstDigest = await computeLocalSourceDigest(projectDir);
  const middleGit = await readGitSource(projectDir);
  const middleDigest = await computeLocalSourceDigest(projectDir);
  const finalGit = await readGitSource(projectDir);
  // Git does not report supported files hidden by .gitignore. Re-read the
  // managed source after the final Git probe so a hidden-file write during
  // that probe cannot leave an earlier digest looking stable.
  const sourceDigest = await computeLocalSourceDigest(projectDir);
  const postDigestGit = await readGitSource(projectDir);
  // Re-read managed source after the closing Git probe. A Git-ignored source
  // file can change while Git is running without affecting its observation.
  // A change after this final read is a new edit after the gate, equivalent to
  // one made immediately after this function returns.
  const postGitSourceDigest = await computeLocalSourceDigest(projectDir);
  const gitStable = (left: GitSource, right: GitSource) =>
    left.commitSha === right.commitSha &&
    left.clean === right.clean &&
    left.repositoryAvailable === right.repositoryAvailable &&
    left.indeterminate === right.indeterminate;
  const gitSource = gitStable(firstGit, middleGit) &&
      gitStable(middleGit, finalGit) && firstDigest === middleDigest &&
      gitStable(finalGit, postDigestGit) && middleDigest === sourceDigest &&
      sourceDigest === postGitSourceDigest
    ? postDigestGit
    : {
      ...postDigestGit,
      commitSha: null,
      clean: false,
      indeterminate: true as const,
    };
  return { gitSource, sourceDigest: postGitSourceDigest };
}

async function computeLocalSourceDigest(projectDir: string): Promise<string | null> {
  try {
    // The same helper push digests its upload with, so a receipt's
    // `localSourceDigest` stays recomputable however that file set changes.
    return (await capturePushSourceDigest(projectDir)).sourceDigest;
  } catch {
    // A directory push itself cannot read, such as one holding a symlinked
    // `.vfignore`, has no digest to compare. That is not a pass: against a
    // receipt carrying a digest it refuses the deploy, and a refreshing caller
    // pushes so the push reports the real read failure. Only a pre-digest
    // receipt falls back to the Git observation, which is all it ever had.
    return null;
  }
}

export function assertProjectOwnership(
  resourceType: "Environment" | "Release",
  resource: { id: string; projectId?: string },
  projectId: string,
): void {
  if (resource.projectId && resource.projectId !== projectId) {
    throw DEPLOYMENT_ERROR.create({
      detail: `${resourceType} ${resource.id} does not belong to resolved project ${projectId}`,
    });
  }
}

export async function resolvePushedSource(input: {
  projectDir: string;
  controlPlane: string;
  projectId: string;
  projectSlug: string;
  branch: string;
  /** Enforce that the receipt still describes local source, for owning callers. */
  enforceWorkingTreeClean?: boolean;
  /**
   * Optional working-tree observation for callers that intentionally bind a
   * decision and validation to one read. Resolved here when the caller omits
   * it. Apply flows omit it at the final gate to detect intervening edits.
   */
  local?: LocalSourceObservation | null;
  /** Testable source observer used when {@link local} is omitted. */
  observeSource?: typeof observeLocalSource;
}): Promise<{ commitSha: string | null; sourceDigest: string }> {
  const receipt = await readPushReceipt(input.projectDir);
  if (!receipt) {
    throw new Error(
      `No verified push found for branch "${input.branch}". Run veryfront push --branch ${input.branch} before deploying.`,
    );
  }

  const enforceClean = input.enforceWorkingTreeClean !== false;
  const observeSource = input.observeSource ?? observeLocalSource;
  // Promoting a project named by slug never uploads this directory, so its
  // digest would be scanned only to be discarded. Read Git alone there: the
  // commit comparison still runs, and the O(project size) read does not.
  const local = input.local ??
    (enforceClean
      ? await observeSource(input.projectDir)
      : { gitSource: await resolveGitSource(input.projectDir), sourceDigest: null });
  if (local.gitSource.indeterminate) {
    throw DEPLOYMENT_ERROR.create({
      detail:
        "Git provenance could not be verified. Ensure Git can inspect the project checkout. " +
        "In GitHub Actions, ensure GITHUB_SHA matches the checked-out HEAD, then retry the deploy.",
    });
  }
  const commitSha = validatePushReceipt(receipt, {
    controlPlane: input.controlPlane,
    projectId: input.projectId,
    projectSlug: input.projectSlug,
    branch: input.branch,
    commitSha: local.gitSource.commitSha,
    clean: local.gitSource.clean,
    localSourceDigest: local.sourceDigest,
    enforceClean,
  });
  return { commitSha, sourceDigest: receipt.sourceDigest };
}

function formatSourceReference(commitSha: string | null): string {
  return commitSha ? `pushed commit ${commitSha}` : "pushed source digest";
}

function boundedReleaseSourceVerificationOptions(
  options: VerificationRetryOptions,
): Required<VerificationRetryOptions> {
  const attempts = options.attempts === undefined
    ? MAX_RELEASE_SOURCE_VERIFICATION_ATTEMPTS
    : Number.isFinite(options.attempts)
    ? Math.min(MAX_RELEASE_SOURCE_VERIFICATION_ATTEMPTS, Math.max(1, Math.trunc(options.attempts)))
    : MAX_RELEASE_SOURCE_VERIFICATION_ATTEMPTS;
  const delayMs = options.delayMs === undefined
    ? MAX_RELEASE_SOURCE_VERIFICATION_DELAY_MS
    : Number.isFinite(options.delayMs)
    ? Math.min(
      MAX_RELEASE_SOURCE_VERIFICATION_DELAY_MS,
      Math.max(0, Math.trunc(options.delayMs)),
    )
    : MAX_RELEASE_SOURCE_VERIFICATION_DELAY_MS;
  return { attempts, delayMs };
}

export async function verifyReleaseSource(
  controlPlane: DeployControlPlane,
  projectReference: string,
  expected: ReleaseSourceExpectation,
  options: VerificationRetryOptions = {},
): Promise<ReleaseSourceVerification> {
  const release = await controlPlane.getRelease(projectReference, expected.releaseId);
  if (release.id !== expected.releaseId) {
    throw DEPLOYMENT_ERROR.create({
      detail: `Release read-back returned ${release.id}; expected ${expected.releaseId}`,
    });
  }
  assertProjectOwnership("Release", release, expected.projectId);
  if (expected.releaseName && release.name !== expected.releaseName) {
    throw DEPLOYMENT_ERROR.create({
      detail: `Release ${expected.releaseId} no longer matches the created release name`,
    });
  }
  if (!release.version) {
    throw RELEASE_MISSING_VERSION.create({
      detail: `Release ${expected.releaseId} has no version`,
    });
  }

  const { attempts, delayMs } = boundedReleaseSourceVerificationOptions(options);
  let sourceDigest = "";

  for (let attempt = 0; attempt < attempts; attempt++) {
    const files = [];
    for await (const file of controlPlane.listReleaseFiles(projectReference, expected.releaseId)) {
      files.push(file);
    }
    sourceDigest = await computeSourceDigest(files);
    if (sourceDigest === expected.sourceDigest) {
      return {
        projectId: expected.projectId,
        releaseId: expected.releaseId,
        releaseVersion: release.version,
        commitSha: expected.commitSha,
        sourceDigest,
      };
    }

    // Only diagnose the final listing. Pins affect the served release, so a
    // match without them can explain the mismatch but cannot authorize it.
    if (
      attempt === attempts - 1 &&
      await serverOwnedOmittedSourceDigest(files, computeSourceDigest) === expected.sourceDigest
    ) {
      throw SOURCE_DIGEST_MISMATCH.create({
        detail:
          `Release ${expected.releaseId} includes ${DEPENDENCY_LOCKFILE_PATH} added after your push. ` +
          "Preview can add this file when it resolves dependencies. Review the pins, then run " +
          "veryfront push --branch <branch> for the release branch before deploying again.",
      });
    }

    if (attempt < attempts - 1 && delayMs > 0) await wait(delayMs);
  }

  throw SOURCE_DIGEST_MISMATCH.create({
    detail: `Release ${expected.releaseId} source does not match ${
      formatSourceReference(expected.commitSha)
    }: expected source digest ${expected.sourceDigest}; last observed ${sourceDigest}`,
  });
}

export async function verifyDeployment(
  controlPlane: DeployControlPlane,
  projectReference: string,
  expected: DeploymentExpectation,
  options: DeploymentVerificationOptions = {},
): Promise<DeploymentVerification> {
  const deployment = await controlPlane.getDeployment(projectReference, expected.deploymentId);
  if (
    deployment.id !== expected.deploymentId || deployment.releaseId !== expected.releaseId ||
    deployment.environmentId !== expected.environmentId
  ) {
    throw new Error(
      `Deployment ${expected.deploymentId} does not reference release ${expected.releaseId} and environment ${expected.environmentId}`,
    );
  }

  const verifiedRelease = options.verifiedRelease ?? await verifyReleaseSource(
    controlPlane,
    projectReference,
    expected,
    options.releaseSource,
  );
  if (
    verifiedRelease.projectId !== expected.projectId ||
    verifiedRelease.releaseId !== expected.releaseId ||
    verifiedRelease.commitSha !== expected.commitSha ||
    verifiedRelease.sourceDigest !== expected.sourceDigest
  ) {
    throw new Error(`Verified release source does not match deployment ${expected.deploymentId}`);
  }

  const attempts = Math.max(1, options.attempts ?? 20);
  const delayMs = Math.max(0, options.delayMs ?? 500);
  let observedEnvironment: DeployEnvironment | null = null;

  for (let attempt = 0; attempt < attempts; attempt++) {
    observedEnvironment = await controlPlane.getEnvironment(
      projectReference,
      expected.environmentName,
    );

    if (observedEnvironment) {
      assertProjectOwnership("Environment", observedEnvironment, expected.projectId);
    }

    if (
      observedEnvironment?.id === expected.environmentId &&
      (observedEnvironment.activeDeployment !== undefined
        ? observedEnvironment.activeDeployment?.id === expected.deploymentId &&
          observedEnvironment.activeDeployment.releaseId === expected.releaseId
        : observedEnvironment.deployment?.id === expected.deploymentId &&
          observedEnvironment.deployment.release?.id === expected.releaseId)
    ) {
      return {
        projectId: expected.projectId,
        projectSlug: expected.projectSlug,
        environmentId: expected.environmentId,
        environmentName: expected.environmentName,
        releaseId: expected.releaseId,
        releaseVersion: verifiedRelease.releaseVersion,
        deploymentId: expected.deploymentId,
        commitSha: expected.commitSha,
        sourceDigest: verifiedRelease.sourceDigest,
      };
    }

    if (attempt < attempts - 1 && delayMs > 0) await wait(delayMs);
  }

  const hasActiveDeployment = observedEnvironment?.activeDeployment !== undefined;
  const observedDeploymentId =
    (hasActiveDeployment
      ? observedEnvironment?.activeDeployment?.id
      : observedEnvironment?.deployment?.id) ?? "none";
  const observedReleaseId =
    (hasActiveDeployment
      ? observedEnvironment?.activeDeployment?.releaseId
      : observedEnvironment?.deployment?.release?.id) ?? "none";
  const deploymentKind = hasActiveDeployment ? "serving deployment" : "deployment";
  throw new Error(
    `Deployment verification failed: environment "${expected.environmentName}" still points to ${deploymentKind} ${observedDeploymentId} / release ${observedReleaseId}; expected deployment ${expected.deploymentId} / release ${expected.releaseId}`,
  );
}

async function getProjectRouteDirectories(
  projectDir: string,
): Promise<{ app: string; pages: string; serverComponents: boolean }> {
  const adapter = await runtime.get();
  const config = await getConfig(projectDir, adapter);
  return {
    app: normalizeConfiguredRouteDirectory(config.directories?.app ?? "app"),
    pages: normalizeConfiguredRouteDirectory(config.directories?.pages ?? "pages"),
    serverComponents: isRSCEnabled(config),
  };
}

function normalizeConfiguredRouteDirectory(path: string): string {
  return path.replace(/\\/g, "/");
}

function isAbsoluteConfiguredRouteDirectory(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:\//.test(path);
}

function resolveProjectRouteDirectory(
  projectDir: string,
  directory: string,
  name: "app" | "pages",
): string {
  if (isAbsoluteConfiguredRouteDirectory(directory)) {
    throw new Error(
      `Configured ${name} directory "${directory}" must be project-relative. Set directories.${name} to a path inside the project, for example "${name}" or "src/${name}".`,
    );
  }

  const projectRoot = normalizePath(projectDir);
  const routeRoot = normalizePath(resolve(projectRoot, directory));
  if (!isWithinDirectory(projectRoot, routeRoot)) {
    throw new Error(
      `Configured ${name} directory "${directory}" resolves outside the project directory. Set directories.${name} to a project-relative path inside the project.`,
    );
  }
  return routeRoot;
}

/**
 * Refuse a configuration file Veryfront Cloud can never read.
 *
 * A hosted project's config is evaluated as data, not imported, so a config
 * that imports an extension is rejected on every request: the deploy reports
 * success and the environment answers 500 to all traffic. Deciding it here
 * costs one parse and turns that into a message before anything is created.
 *
 * Only rejections the source alone decides reach this far (see
 * `findHostedConfigIncompatibility`), so a config whose values depend on
 * deployment environment variables is never blocked by a difference between
 * that environment and the developer's.
 */
async function assertConfigIsDeployable(projectDir: string): Promise<void> {
  const fs = createFileSystem();
  const configFile = await findVeryfrontConfigFile(projectDir, (path) => fs.exists(path));
  if (!configFile) return;

  let source: string;
  try {
    source = await fs.readTextFile(configFile.path);
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }

  const incompatibility = await findHostedConfigIncompatibility(source, configFile.fileName);
  if (!incompatibility) return;

  throw CONFIG_NOT_DEPLOYABLE.create({
    detail: formatHostedConfigIncompatibility(incompatibility, configFile.fileName),
    context: {
      configFile: configFile.fileName,
      code: incompatibility.code,
      reason: incompatibility.reason,
      ...(incompatibility.line === undefined ? {} : { line: incompatibility.line }),
    },
  });
}

/** Explicit form of the comparator-less sort: UTF-16 code-unit order. */
function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

interface ProjectPageRoutes {
  /** Every page route, sorted. */
  all: string[];
  /** Routes whose page stays on the server, so their release has no browser modules. */
  serverOnly: ReadonlySet<string>;
}

async function collectProjectPageRoutes(projectDir: string): Promise<ProjectPageRoutes> {
  const fs = createFileSystem();
  const directories = await getProjectRouteDirectories(projectDir);
  const routes = new Set<string>();
  const serverOnly = new Set<string>();

  async function walk(rootDir: string, dir: string, routeRoot: "app" | "pages"): Promise<void> {
    let entries;
    try {
      if (!(await fs.exists(dir))) return;
      entries = await fs.readDir(dir);
    } catch (error) {
      if (isNotFoundError(error)) return;
      throw error;
    }

    for await (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) {
        await walk(rootDir, path, routeRoot);
        continue;
      }
      if (!/\.(tsx|ts|jsx|mdx|js)$/.test(entry.name)) continue;

      const relativePath = relative(rootDir, path).replace(/\\/g, "/");
      if (relativePath === "." || relativePath === ".." || relativePath.startsWith("../")) {
        continue;
      }
      const route = routeForPage(`${routeRoot}/${relativePath}`);
      if (!route) continue;
      routes.add(route);
      if (
        directories.serverComponents && routeRoot === "app" &&
        !hasUseClientDirective(await fs.readTextFile(path), path)
      ) {
        serverOnly.add(route);
      }
    }
  }

  const appDir = resolveProjectRouteDirectory(projectDir, directories.app, "app");
  const pagesDir = resolveProjectRouteDirectory(projectDir, directories.pages, "pages");
  await Promise.all([
    walk(appDir, appDir, "app"),
    walk(pagesDir, pagesDir, "pages"),
  ]);

  return { all: [...routes].sort(compareCodeUnits), serverOnly };
}

function assertReadyManifestCoversPageRoutes(
  releaseId: string,
  result: ReleaseAssetManifestResponse,
  expectedRoutes: string[],
  serverOnlyRoutes: ReadonlySet<string>,
): void {
  const manifest = result.manifest;
  if (!manifest) {
    throw new Error(
      `Release assets for ${releaseId} are ready but no manifest body was returned. Check the release asset build and run deploy again.`,
    );
  }

  const moduleCount = Object.keys(manifest.modules).length;
  const missingRoutes = expectedRoutes.filter((route) => {
    const modules = manifest.routes[route]?.modules;
    return !modules || (modules.length === 0 && !serverOnlyRoutes.has(route));
  });
  const needsModules = expectedRoutes.some((route) => !serverOnlyRoutes.has(route));
  if (missingRoutes.length > 0 || (needsModules && moduleCount === 0)) {
    throw new Error(
      `Release assets for ${releaseId} are ready but do not include browser modules for this app. ${
        missingRoutes.length > 0 ? `Missing routes: ${missingRoutes.join(", ")}. ` : ""
      }The deployed page would not hydrate; check the release asset build and run deploy again.`,
    );
  }
}

/** Upper bound for a plausible manifest state value from the control plane. */
const MAX_MANIFEST_STATE_LENGTH = 64;

/**
 * The manifest row appears the moment the project runtime begins the build, so
 * never seeing one is a different failure from a build that is merely slow: the
 * control plane's signed `task:release-asset-build` dispatch never reached the
 * builder. Something in front of the runtime's control-plane handler answered
 * it, and the operator needs to be told that rather than sent to inspect a
 * build that never started.
 */
const RELEASE_ASSET_BUILD_NEVER_STARTED_HINT =
  "No manifest was ever created for this release, so the release asset build " +
  'dispatch (POST /api/control-plane/runs/{runId}/execute, target "task:release-asset-build") ' +
  "never reached the builder on the deployed runtime. Check the runtime logs for this " +
  "release, and any request gate in front of it such as the project's middleware.ts or a " +
  "security policy in veryfront.config.";

function releaseAssetPollingTimeoutError(options: {
  timeoutMs: number;
  lastState: string;
  /** The most recent retryable read failure, or `null` if the last read succeeded. */
  lastTransientFailure: string | null;
  /** Whether any read ever returned a manifest row. */
  observedManifest: boolean;
  /** Whether any read ever failed retryably, including reads a later success followed. */
  observedTransientFailure: boolean;
}): Error {
  const { lastState, lastTransientFailure, observedManifest, observedTransientFailure } = options;
  const timeoutSeconds = Math.ceil(options.timeoutMs / 1000);
  // Only claim the dispatch never landed when nothing else can explain the
  // silence: a manifest read that failed leaves the build state unknown for
  // that window, so it rules out the stronger claim even if later reads
  // succeeded and returned no row.
  const neverStarted = !observedManifest && !observedTransientFailure;
  return new Error(
    `Release assets were not ready within ${timeoutSeconds}s (last state: ${lastState}${
      lastTransientFailure === null ? "" : `; last control-plane failure: ${lastTransientFailure}`
    }). ${
      neverStarted
        ? RELEASE_ASSET_BUILD_NEVER_STARTED_HINT
        : lastState === "queued" || lastState === "building"
        ? "This timeout does not mean the build failed; it may still finish. Check the release asset state " +
          "before you run deploy again; a new deploy starts a new release."
        : "Check the release asset build and run deploy again."
    }`,
  );
}

async function readReleaseAssetManifestBeforeDeadline(options: {
  controlPlane: DeployControlPlane;
  projectSlug: string;
  releaseId: string;
  remainingMs: number;
  timeoutError: Error;
}): Promise<Awaited<ReturnType<DeployControlPlane["getReleaseAssetManifest"]>>> {
  const abortController = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      reject(options.timeoutError);
      abortController.abort();
    }, options.remainingMs);
  });

  try {
    return await Promise.race([
      options.controlPlane.getReleaseAssetManifest(options.projectSlug, options.releaseId, {
        signal: abortController.signal,
      }),
      deadline,
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export async function waitForReleaseAssetManifest(
  controlPlane: DeployControlPlane,
  projectSlug: string,
  releaseId: string,
  options: {
    expectedRoutes?: string[];
    /** Expected routes that may have no browser modules, because their page stays on the server. */
    serverOnlyRoutes?: ReadonlySet<string>;
    pollIntervalMs?: number;
    timeoutMs?: number;
  } = {},
): Promise<ReadyReleaseAssetManifestResponse> {
  const pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 2_000);
  const timeoutMs = Math.max(
    pollIntervalMs,
    options.timeoutMs ?? DEFAULT_RELEASE_ASSET_MANIFEST_TIMEOUT_MS,
  );
  const expectedRoutes = options.expectedRoutes ?? [];
  const serverOnlyRoutes = options.serverOnlyRoutes ?? new Set<string>();
  const deadline = Date.now() + timeoutMs;
  let lastState = "missing";
  let lastTransientFailure: string | null = null;
  let observedManifest = false;
  let observedTransientFailure = false;

  for (;;) {
    const remainingMs = deadline - Date.now();
    const timeoutError = releaseAssetPollingTimeoutError({
      timeoutMs,
      lastState,
      lastTransientFailure,
      observedManifest,
      observedTransientFailure,
    });
    if (remainingMs <= 0) throw timeoutError;

    let raw: Awaited<ReturnType<DeployControlPlane["getReleaseAssetManifest"]>> = null;
    try {
      raw = await readReleaseAssetManifestBeforeDeadline({
        controlPlane,
        projectSlug,
        releaseId,
        remainingMs,
        timeoutError,
      });
      lastTransientFailure = null;
      if (raw === null) lastState = "missing";
    } catch (error) {
      if (!isRetryableApiReadError(error)) throw error;
      const status = getErrorStatus(error);
      lastTransientFailure = status === undefined
        ? "a transient connection failure"
        : `HTTP ${status}`;
      observedTransientFailure = true;
    }
    if (raw !== null) {
      observedManifest = true;
      const state = readUntrustedOwnDataProperty(raw, "state");
      if (!isSafeBoundedText(state, MAX_MANIFEST_STATE_LENGTH)) {
        throw new Error(`Release assets for ${releaseId} returned an invalid state response`);
      }
      lastState = state;

      if (state === "ready") {
        const result = parseReadyReleaseAssetManifestResponse(raw, releaseId);
        if (!result) {
          // Naming the failing check matters: a schema mismatch is fixed by
          // deploying a matching framework build, while "rebuild the assets"
          // sends the operator to rebuild against the same mismatched builder.
          const reason = describeReadyReleaseAssetManifestRejection(raw, releaseId);
          throw DEPLOYMENT_ERROR.create({
            detail: `Release assets for ${releaseId} could not be read: ${reason}.`,
            context: { releaseId },
          });
        }
        assertReadyManifestCoversPageRoutes(releaseId, result, expectedRoutes, serverOnlyRoutes);
        return result;
      }
      if (state === "partial") {
        throw DEPLOYMENT_ERROR.create({
          detail:
            `Release asset build produced an unsupported partial manifest for release ${releaseId}.`,
          context: { releaseId },
        });
      }
      if (state === "failed") {
        throw DEPLOYMENT_ERROR.create({
          detail: `Release asset build failed for release ${releaseId}.`,
          context: { releaseId },
        });
      }
      if (state === "superseded") {
        throw new Error(
          `Release assets for ${releaseId} were superseded by a newer build. Run deploy again.`,
        );
      }
      if (state !== "queued" && state !== "building") {
        throw new Error(
          `Release assets for ${releaseId} returned an unsupported state response: ${state}`,
        );
      }
    }

    await wait(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
  }
}

/** The environment's own domain, or null when it has none configured. */
function configuredEnvironmentDomain(environment: DeployEnvironment): string | null {
  const domain = environment.domains?.[0];
  if (!domain) return null;
  return domain.startsWith("http://") || domain.startsWith("https://")
    ? domain
    : `https://${domain}`;
}

/**
 * Rejects an environment whose name has no address the deploy could ever reach.
 *
 * The hosted URL is synthesised as `{slug}.{environment}.veryfront.com`, which
 * only resolves for the labels in `HOSTED_ENVIRONMENT_NAMES`. Any other label —
 * `development`, `qa`, anything an operator invented in Studio — has no wildcard
 * certificate and no routing rule, so the readiness probe cannot succeed: it
 * fails the TLS handshake, or the proxy answers `404 No project configured for
 * domain`. Both are retried as transient, so without this check the deploy
 * pushes source, builds assets, commits a deployment, and only then spends the
 * full readiness window before failing with a message about the deployment.
 *
 * A configured custom domain removes the constraint entirely — routing then has
 * nothing to do with the environment's name — so this only guards the fallback.
 *
 * Call this only for a deploy that will actually ask for that address. A project
 * with no static page route probes nothing, so its name never has to resolve.
 */
function assertEnvironmentIsReachable(environment: DeployEnvironment): void {
  if (configuredEnvironmentDomain(environment) !== null) return;
  if (isHostedEnvironmentName(environment.name)) return;

  throw ENVIRONMENT_NOT_ROUTABLE.create({
    detail: `Environment "${environment.name}" has no Veryfront-hosted address. ` +
      `Veryfront serves ${
        HOSTED_ENVIRONMENT_NAMES.join(", ")
      } at https://<slug>.<environment>.veryfront.com; ` +
      `no other environment name resolves. Deploy to staging or production, or attach a custom ` +
      `domain to "${environment.name}" in Studio under Environments and deploy again. ` +
      `Preview accepts no deployments: veryfront push updates it.`,
    context: { environmentName: environment.name, hostedEnvironments: HOSTED_ENVIRONMENT_NAMES },
  });
}

function buildEnvironmentUrl(projectSlug: string, environment: DeployEnvironment): string {
  return configuredEnvironmentDomain(environment) ??
    buildCanonicalEnvironmentUrl(projectSlug, environment.name);
}

/**
 * Which command an operator reruns after a readiness failure.
 *
 * A release deploy is retried with `veryfront deploy`. A live-source publish
 * belongs to `veryfront up`: `deploy --env preview` is refused, and a bare
 * `deploy` targets production, so "deploy again" would send that operator to
 * the wrong environment.
 */
type ReadinessRetry = "deploy" | "up";

function retryInstruction(retry: ReadinessRetry): string {
  return retry === "up" ? "run veryfront up again" : "deploy again";
}

function buildCanonicalEnvironmentUrl(projectSlug: string, environmentName: string): string {
  return `https://${projectSlug}.${environmentName}.veryfront.com`;
}

function buildEnvironmentProbeUrl(
  baseUrl: string,
  route: string,
  retry: ReadinessRetry = "deploy",
): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(
      `Environment URL "${baseUrl}" is invalid. Check the environment configuration and ${
        retryInstruction(retry)
      }.`,
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      `Environment URL "${baseUrl}" must use HTTP or HTTPS. Check the environment configuration and ${
        retryInstruction(retry)
      }.`,
    );
  }
  if (!route.startsWith("/")) {
    throw new Error(`Environment readiness route "${route}" must start with "/".`);
  }

  const probeUrl = new URL(route, url);
  return route === "/" ? probeUrl.origin : probeUrl.href;
}

function buildReadyEnvironmentUrl(
  baseUrl: string,
  route: string | null,
  retry: ReadinessRetry = "deploy",
): string {
  return route ? buildEnvironmentProbeUrl(baseUrl, route, retry) : baseUrl;
}

function secureEnvironmentProbeUrl(url: string): string {
  const secureUrl = new URL(url);
  secureUrl.protocol = "https:";
  return secureUrl.href;
}

interface EnvironmentReadinessTarget {
  projectId: string;
  projectSlug: string;
  environmentId: string;
  environmentName: string;
  url: string;
  route?: string | null;
  protected: boolean;
  /** The command the operator reruns after a failure; defaults to deploy. */
  retry?: ReadinessRetry;
  apiToken: string;
  /**
   * A token bound to this environment, obtained by exchanging `apiToken`, and
   * sent to the gate in its place. Not a session: the API refuses it as one.
   */
  environmentAccessToken?: string;
}

interface EnvironmentReadinessProbe {
  url: string;
  authenticate: boolean;
  acceptAuthenticationChallenge: boolean;
}

function isMatchingVeryfrontHostedUrl(
  url: URL,
  target: EnvironmentReadinessTarget,
): boolean {
  const hostname = url.hostname.toLowerCase();
  if (!hostname.endsWith(".veryfront.com") && !hostname.endsWith(".veryfront.org")) {
    return false;
  }
  const parsed = parseProjectDomain(hostname);
  if (!parsed.isVeryfrontDomain) return false;
  // An environment address names IDs that anyone can write, so the session is
  // only sent when both are this deploy's own project and environment.
  if (parsed.environmentAddress !== undefined) {
    const address = parsed.environmentAddress;
    return address !== null &&
      address.projectId === target.projectId.toLowerCase() &&
      address.environmentId === target.environmentId.toLowerCase();
  }
  return parsed.slug === target.projectSlug.toLowerCase() &&
    parsed.environment === target.environmentName.toLowerCase();
}

const MAX_JWT_SEGMENT_CODE_UNITS = 8 * 1024;

/** Decode one base64url JWT segment into a plain object, or null if it is not one. */
function decodeJwtSegment(segment: string | undefined): object | null {
  if (segment === undefined) return null;
  if (segment.length === 0 || segment.length > MAX_JWT_SEGMENT_CODE_UNITS) return null;
  try {
    const base64 = segment.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Whether a stored credential could satisfy the protected-environment gate.
 *
 * The gate reads `userId` from the verified JWT payload and has no API-key
 * branch, so presenting an opaque key only leaks it. Reads what the gate
 * reads, and withholds anything it cannot recognise.
 */
function isSessionCredential(apiToken: string): boolean {
  const segments = apiToken.split(".");
  if (segments.length !== 3) return false;

  const header = decodeJwtSegment(segments[0]);
  if (header === null || typeof readUntrustedOwnDataProperty(header, "alg") !== "string") {
    return false;
  }

  const payload = decodeJwtSegment(segments[1]);
  if (payload === null) return false;
  const userId = readUntrustedOwnDataProperty(payload, "userId");
  return typeof userId === "string" && userId.length > 0;
}

function buildEnvironmentReadinessProbes(
  target: EnvironmentReadinessTarget,
): EnvironmentReadinessProbe[] {
  const route = target.route === undefined ? "/" : target.route;
  if (route === null) return [];

  // Without a session credential the probe cannot get past the gate. Its
  // challenge still proves routing resolves and the proxy is serving this
  // environment — the most this step can establish, and the deployment it
  // would otherwise fail is already committed and verified. Same allowance the
  // protected custom-domain probe below already makes.
  const canAuthenticate = isSessionCredential(target.environmentAccessToken ?? target.apiToken);
  // A gate that refuses an exchanged token says something about the key
  // owner's access, not about the app. The deployment is already committed, so
  // that reads as gated rather than failing the deploy.
  const tolerateChallenge = !canAuthenticate || target.environmentAccessToken !== undefined;

  const targetUrl = buildEnvironmentProbeUrl(target.url, route, target.retry);
  if (target.protected && !isMatchingVeryfrontHostedUrl(new URL(targetUrl), target)) {
    const challengeProbe = {
      url: targetUrl,
      authenticate: false,
      acceptAuthenticationChallenge: true,
    };
    // The canonical companion probe only exists where the platform routes it.
    // An environment on a custom domain may be named anything, and synthesising
    // an address for a name hosting cannot serve would poll an unreachable host
    // to the deadline after the custom domain has already answered.
    if (!isHostedEnvironmentName(target.environmentName)) return [challengeProbe];
    return [
      challengeProbe,
      {
        url: buildEnvironmentProbeUrl(
          buildCanonicalEnvironmentUrl(target.projectSlug, target.environmentName),
          route,
          target.retry,
        ),
        authenticate: canAuthenticate,
        acceptAuthenticationChallenge: tolerateChallenge,
      },
    ];
  }
  return [{
    url: target.protected ? secureEnvironmentProbeUrl(targetUrl) : targetUrl,
    authenticate: target.protected && canAuthenticate,
    acceptAuthenticationChallenge: target.protected && tolerateChallenge,
  }];
}

/**
 * Why no environment access token could be obtained. A bounded class, never the
 * server's words: the warning that names it is operator-facing output.
 */
type EnvironmentAccessFailure =
  | "unsupported"
  | "refused"
  | "rate_limited"
  | "unreachable"
  | "unusable";

/** What the deploy could obtain to probe past a protected environment's gate. */
type EnvironmentAccess =
  | { kind: "session" }
  | { kind: "exchanged"; token: string }
  | { kind: "unavailable"; failure: EnvironmentAccessFailure; status?: number };

function classifyEnvironmentAccessFailure(error: unknown): EnvironmentAccess {
  const status = getErrorStatus(error);
  if (status === 405 || status === 501) {
    return { kind: "unavailable", failure: "unsupported", status };
  }
  // The exchange hides every denial as 404 not_found: a key without access, a key
  // for another project, and an unknown project or environment look the same.
  if (status === 401 || status === 403 || status === 404) {
    return { kind: "unavailable", failure: "refused", status };
  }
  if (status === 429) return { kind: "unavailable", failure: "rate_limited", status };
  return { kind: "unavailable", failure: "unreachable", ...(status ? { status } : {}) };
}

/**
 * An API key cannot pass the gate, but the API can exchange it for a token
 * bound to this environment that does. Failing to obtain one must not fail a
 * committed deploy: the probe then establishes what it always could, that the
 * gate answers.
 */
async function resolveEnvironmentAccess(
  controlPlane: DeployControlPlane,
  apiToken: string,
  target: EnvironmentAccessTarget,
): Promise<EnvironmentAccess> {
  if (isSessionCredential(apiToken)) return { kind: "session" };
  try {
    const credential = await controlPlane.createEnvironmentAccessToken(target);
    if (!isSessionCredential(credential.accessToken)) {
      return { kind: "unavailable", failure: "unusable" };
    }
    return { kind: "exchanged", token: credential.accessToken };
  } catch (error) {
    return classifyEnvironmentAccessFailure(error);
  }
}

function describeEnvironmentAccessFailure(
  access: Extract<EnvironmentAccess, { kind: "unavailable" }>,
): string {
  const status = access.status === undefined ? "" : ` (HTTP ${access.status})`;
  switch (access.failure) {
    case "unsupported":
      return `the Cloud API does not offer the environment access token exchange${status}`;
    case "refused":
      return `the Cloud API refused to issue an environment access token for this API key${status}`;
    case "rate_limited":
      return `the Cloud API rate limited the environment access token exchange${status}`;
    case "unusable":
      return "the Cloud API returned a token the gate cannot read";
    case "unreachable":
      return `the environment access token exchange did not complete${status}`;
  }
}

function isVeryfrontSignInUrl(url: URL): boolean {
  const hostname = url.hostname.toLowerCase();
  return (hostname === "veryfront.com" || hostname === "veryfront.org") &&
    (url.pathname === "/sign-in" || url.pathname.startsWith("/sign-in/"));
}

function isSignInRedirect(response: Response, requestUrl: string): boolean {
  if (response.status < 300 || response.status >= 400) return false;
  const location = response.headers.get("location");
  if (!location) return false;

  try {
    return isVeryfrontSignInUrl(new URL(location, requestUrl));
  } catch {
    return false;
  }
}

/** A challenge is a sign-in redirect, a 401, or a 403; say which one arrived. */
function describeAuthenticationChallenge(
  probe: EnvironmentReadinessProbe,
  status: number,
  signInRedirect: boolean,
  retry: ReadinessRetry = "deploy",
): string {
  const again = retryInstruction(retry);
  if (probe.authenticate) {
    return `Could not authenticate the protected environment URL ${probe.url}. Run veryfront login and ${again}.`;
  }
  if (signInRedirect) {
    return `Environment URL ${probe.url} redirected to sign-in. Check its protection settings and ${again}.`;
  }
  return `Environment URL ${probe.url} returned HTTP ${status}. Check its protection settings and ${again}.`;
}

function isTransientEnvironmentStatus(status: number): boolean {
  return status === 404 || status === 408 || status === 425 || status === 429 || status >= 500;
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Readiness does not depend on response payload cleanup.
  }
}

const PROBE_FAILURE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const PROBE_FAILURE_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

function probeFailureField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** First transport code on the error, its cause chain, or an aggregated connect attempt. */
function findProbeFailureCode(error: unknown, depth = 0): string | undefined {
  if (depth > 4 || typeof error !== "object" || error === null) return undefined;
  const code = probeFailureField(error, "code");
  if (typeof code === "string" && PROBE_FAILURE_CODE_PATTERN.test(code)) return code;
  const attempts = probeFailureField(error, "errors");
  if (Array.isArray(attempts)) {
    for (const attempt of attempts.slice(0, 8)) {
      const found = findProbeFailureCode(attempt, depth + 1);
      if (found) return found;
    }
  }
  return findProbeFailureCode(probeFailureField(error, "cause"), depth + 1);
}

/** One connect attempt a failed probe reports: where it went and how it failed. */
type ProbeConnectAttempt = Readonly<{ address: string; code: string | undefined }>;

/**
 * Every connect attempt in the error, in the order the runtime listed them.
 *
 * Node carries the peer address in `address` next to that attempt's transport
 * code, so a refused or unreachable probe can be placed without resolving the
 * host a second time. Deno's fetch exposes no such field, and readiness then
 * falls back to the transport reason alone.
 */
function collectProbeConnectAttempts(
  error: unknown,
  depth = 0,
  found: ProbeConnectAttempt[] = [],
): ProbeConnectAttempt[] {
  if (depth > 4 || found.length >= 8 || typeof error !== "object" || error === null) return found;
  const address = probeFailureField(error, "address");
  if (typeof address === "string" && address.length <= 45) {
    const code = probeFailureField(error, "code");
    found.push({
      address,
      code: typeof code === "string" && PROBE_FAILURE_CODE_PATTERN.test(code) ? code : undefined,
    });
  }
  const attempts = probeFailureField(error, "errors");
  if (Array.isArray(attempts)) {
    for (const attempt of attempts.slice(0, 8)) {
      collectProbeConnectAttempts(attempt, depth + 1, found);
    }
  }
  return collectProbeConnectAttempts(probeFailureField(error, "cause"), depth + 1, found);
}

/**
 * The attempt worth reporting.
 *
 * A dual-stack host produces one attempt per family, and only an attempt to a
 * reserved address can explain a blocked range, so that one outranks whichever
 * the runtime listed first. Its own code travels with it: pairing one attempt's
 * address with another's code would assert a cause neither of them reported.
 */
function findProbeConnectAttempt(error: unknown): ProbeConnectAttempt | undefined {
  const attempts = collectProbeConnectAttempts(error);
  return attempts.find((attempt) => reservedAddressKind(attempt.address) !== undefined) ??
    attempts[0];
}

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

type ReservedAddressKind = "private" | "loopback" | "link-local";

/** RFC 1918 and carrier-grade NAT, loopback and link-local; every other IPv4 is public. */
function reservedIpv4Kind(address: string): ReservedAddressKind | undefined {
  const octets = IPV4_PATTERN.exec(address)?.slice(1).map(Number);
  if (octets === undefined || octets.some((octet) => octet > 255)) return undefined;
  const [first, second] = octets;
  if (first === undefined || second === undefined) return undefined;
  if (first === 127) return "loopback";
  if (first === 169 && second === 254) return "link-local";
  if (first === 10) return "private";
  if (first === 172 && second >= 16 && second <= 31) return "private";
  if (first === 192 && second === 168) return "private";
  if (first === 100 && second >= 64 && second <= 127) return "private";
  return undefined;
}

/**
 * Which reserved range an address sits in, if any.
 *
 * RFC 1918 and carrier-grade NAT, loopback and link-local for IPv4; loopback,
 * link-local and unique-local for IPv6, from the first hextet rather than a
 * full parse. Anything this cannot place counts as public: a wrong "not
 * reachable from here" sends an operator after the wrong cause.
 */
function reservedAddressKind(address: string): ReservedAddressKind | undefined {
  // A link-local literal may carry a zone id, as in fe80::1%eth0.
  const literal = (address.split("%")[0] ?? "").toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(literal)?.[1];
  const ipv4Kind = reservedIpv4Kind(mapped ?? literal);
  if (ipv4Kind !== undefined) return ipv4Kind;
  // Only an IPv6 literal gets past here: the field this came from is not
  // guaranteed to hold an address at all, and a host name must never be
  // printed as one.
  if (!/^[0-9a-f:]+$/.test(literal) || !literal.includes(":")) return undefined;
  if (literal === "::1") return "loopback";
  // Compression hides leading zeros, so fd5:: is 0fd5:: and not unique-local.
  const hextet = literal.split(":")[0];
  if (hextet === undefined || hextet === "") return undefined;
  const prefix = Number.parseInt(hextet, 16);
  if (!Number.isFinite(prefix)) return undefined;
  if (prefix >= 0xfe80 && prefix <= 0xfebf) return "link-local";
  if (prefix >= 0xfc00 && prefix <= 0xfdff) return "private";
  return undefined;
}

/** Codes that report an attempt which never reached the host at all. */
function isRoutingFailureCode(code: string | undefined): boolean {
  return code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT";
}

/**
 * What a readiness timeout tells an operator to do, and the peer address, if
 * any, that earned more than the usual advice.
 *
 * `up` and `deploy` from a sandbox, a container or a CI runner commonly land
 * here: the environment host resolves to an address inside the cluster, and
 * that network has no route to it or blocks reserved ranges outright. The
 * transport reason on its own reads as a broken deployment and sends the
 * operator to Studio, which cannot help.
 *
 * How far that goes depends on the code. A code that reports no route proves
 * the network never reached the host, so it replaces the advice. A refusal or
 * a reset came back from somewhere, and a host with nothing listening yet
 * refuses exactly the same way, so there the range is only worth mentioning
 * after the advice it cannot overrule. Loopback is left out entirely: it is
 * always reachable, so a refusal there is never about routing.
 *
 * The address is reported because it is the evidence, and only when it sits in
 * a reserved range: a public peer address, and every host name the thrown
 * message carries, stay out of the output.
 */
function describeReadinessTimeoutRemedy(input: {
  attempt: ProbeConnectAttempt | undefined;
  retry: ReadinessRetry;
  advice: string;
}): Readonly<{ remedy: string; peerAddress: string | undefined }> {
  const { attempt, retry, advice } = input;
  const kind = attempt === undefined ? undefined : reservedAddressKind(attempt.address);
  if (attempt === undefined || kind === undefined || kind === "loopback") {
    return { remedy: advice, peerAddress: undefined };
  }
  const range = `a ${kind} address (${attempt.address})`;
  if (isRoutingFailureCode(attempt.code)) {
    return {
      remedy: `The host resolves to ${range}, which this network has no route to; sandboxes, ` +
        `containers and CI runners commonly block those ranges. ${
          retry === "up" ? "Run veryfront up" : "Deploy"
        } from a network that can reach that address.`,
      peerAddress: attempt.address,
    };
  }
  return {
    remedy: `${advice} The host also resolves to ${range}: if this network blocks those ranges, ` +
      `as a sandbox, container or CI runner commonly does, ${
        retry === "up" ? "run veryfront up" : "deploy"
      } from a network that can reach that address instead.`,
    peerAddress: attempt.address,
  };
}

function isProbeDeadlineAbort(error: unknown): boolean {
  const name = probeFailureField(error, "name");
  return name === "TimeoutError" || name === "AbortError";
}

function probeFailureMessages(error: unknown): string {
  const messages: string[] = [];
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const message = probeFailureField(current, "message");
    // Deno repeats the request URL in the message; a slug such as `tls-demo`
    // must not decide the reason.
    if (typeof message === "string") messages.push(message.replace(/\bhttps?:\/\/\S*/gi, ""));
    current = probeFailureField(current, "cause");
  }
  return messages.join(" ");
}

function probeFailureReason(name: string | undefined, code: string | undefined, text: string) {
  if (name === "TimeoutError" || name === "AbortError") return "no response before the deadline";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "DNS lookup failed";
  if (code === "ECONNREFUSED") return "connection refused";
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") {
    return "connection reset";
  }
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") return "connection timed out";
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "host unreachable";
  if (code !== undefined && /CERT|TLS|SSL|SIGNATURE/.test(code)) return "TLS failure";
  if (code !== undefined) return undefined;
  // Deno's fetch carries the failed phase only in its message.
  if (/dns error|failed to lookup address/i.test(text)) return "DNS lookup failed";
  if (/connection refused/i.test(text)) return "connection refused";
  if (/connection reset|broken pipe/i.test(text)) return "connection reset";
  if (/certificate|tls|handshake/i.test(text)) return "TLS failure";
  if (/unreachable/i.test(text)) return "host unreachable";
  if (/timed out/i.test(text)) return "connection timed out";
  return undefined;
}

/**
 * Why a readiness probe produced no HTTP response.
 *
 * Only the error name, an allow-listed shape of transport code and a fixed
 * reason reach the operator. The thrown message is read to classify a Deno
 * failure and never echoed: it can carry hosts and addresses that the readiness
 * step has no business printing.
 */
function describeProbeFailure(error: unknown): string {
  const rawName = probeFailureField(error, "name");
  const name = typeof rawName === "string" && PROBE_FAILURE_NAME_PATTERN.test(rawName)
    ? rawName
    : undefined;
  const code = findProbeFailureCode(error);
  const reason = probeFailureReason(name, code, probeFailureMessages(error));
  const evidence = [name === "Error" && code ? undefined : name, code]
    .filter((part) => part !== undefined)
    .join(" ");
  return `network error${reason ? `: ${reason}` : ""}${evidence ? ` (${evidence})` : ""}`;
}

/**
 * What the readiness step actually established about the environment URL.
 *
 * `served` is the only outcome in which the app itself was observed answering.
 * A protected environment challenges an unauthenticated probe at the access
 * gate, and this CLI cannot get past that gate holding an API key rather than a
 * session, so `gated` means routing resolves and nothing more: the app behind
 * it may be answering 503 to every signed-in visitor. Reporting the two the
 * same way is what lets a broken deployment finish with a green tick.
 */
export type EnvironmentReadiness =
  | Readonly<{ kind: "served" }>
  | Readonly<{ kind: "unprobed" }>
  | Readonly<{ kind: "gated"; url: string; status: number }>;

const DEFAULT_SOURCE_MATCH_TIMEOUT_MS = 30_000;

/**
 * Capture a served fingerprint only when the branch still describes this receipt.
 * Nothing in the branch digest is reversed: the control plane only sets aside
 * the dependency lockfile the API owns before comparing the upload digest.
 * Whether the API created that file or rewrote one the push preserved, the
 * comparison accepts it and nothing else: a foreign edit stays a mismatch,
 * including when this invocation reuses an existing receipt instead of pushing.
 */
async function captureBranchSourceSnapshot(input: {
  controlPlane: DeployControlPlane;
  project: DeployProjectRecord;
  branch: string;
  sourceDigest: string;
  projectDir: string;
  timeoutMs?: number;
}): Promise<string | null | undefined> {
  if (!input.controlPlane.getBranchSourceSnapshot) return undefined;
  const timeoutMs = finitePositiveMs(input.timeoutMs, DEFAULT_SOURCE_MATCH_TIMEOUT_MS);
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Race the read as well as aborting it: a client that ignores the signal
  // still cannot hold `up` past the budget.
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error("Branch source read timed out"));
    }, timeoutMs);
  });
  try {
    const { branchSource, receiptOmittedDigest } = await Promise.race([
      (async () => {
        const receipt = await readPushReceipt(input.projectDir);
        return {
          branchSource: await input.controlPlane.getBranchSourceSnapshot!(
            input.project,
            input.branch,
            abort.signal,
          ),
          // Only the receipt this comparison is about can contribute the
          // omission; a directory holding some other receipt proves nothing.
          receiptOmittedDigest: receipt?.sourceDigest === input.sourceDigest
            ? receipt.serverOwnedOmittedSourceDigest
            : undefined,
        };
      })(),
      timedOut,
    ]);
    // Three ways the branch can describe this receipt, and nothing else: it
    // lists what the push recorded; it lists that plus the dependency lockfile
    // the API wrote for a push that uploaded none; or the push preserved a
    // lockfile and the API has since rewritten it, which both sides see once
    // that one file is set aside. A foreign edit changes a file no omission
    // covers, so it reaches none of the three.
    const describesReceipt = branchSource.sourceDigest === input.sourceDigest ||
      branchSource.serverOwnedOmittedSourceDigest === input.sourceDigest ||
      (receiptOmittedDigest !== undefined &&
        branchSource.serverOwnedOmittedSourceDigest === receiptOmittedDigest);
    return describesReceipt ? branchSource.snapshot : null;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether Preview serves the source just pushed.
 *
 * `expectedSnapshot` is the fingerprint {@link captureBranchSourceSnapshot}
 * read for this push; the served value is the `x-veryfront-source-snapshot`
 * header, which the proxy only sends past a protected Preview's access gate.
 * Nothing to compare reports `unavailable`: by now the push has landed, and
 * this check only decides how the result is worded.
 */
async function confirmLiveSource(input: {
  expectedSnapshot: string | null | undefined;
  refreshExpectedSnapshot: (timeoutMs: number) => Promise<string | null | undefined>;
  readiness: EnvironmentReadiness;
  target: EnvironmentReadinessTarget;
  pollIntervalMs?: number;
  timeoutMs?: number;
}): Promise<SourceMatch> {
  if (
    input.readiness.kind !== "served" || input.expectedSnapshot === undefined ||
    !findSourceProbe(input.target)
  ) {
    return "unavailable";
  }
  // A budget the branch read already spent leaves no poll to answer with.
  if (input.timeoutMs !== undefined && input.timeoutMs <= 0) return "unconfirmed";
  return await waitForServedSource(input.target, input.expectedSnapshot, {
    pollIntervalMs: input.pollIntervalMs,
    timeoutMs: finitePositiveMs(input.timeoutMs, DEFAULT_SOURCE_MATCH_TIMEOUT_MS),
    refreshExpectedSnapshot: input.refreshExpectedSnapshot,
  });
}

function finitePositiveMs(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.max(1, Math.trunc(value));
}

/** The probe that passes the access gate; only its responses can name a snapshot. */
function findSourceProbe(
  target: EnvironmentReadinessTarget,
): EnvironmentReadinessProbe | undefined {
  return buildEnvironmentReadinessProbes(target).find((candidate) => candidate.authenticate);
}

/**
 * Poll the authenticated probe until Preview names `expected` as the source
 * snapshot it served, or the timeout passes. A served or redirected response
 * that names no snapshot means this Preview does not expose one there, so
 * waiting cannot help.
 */
export async function waitForServedSource(
  target: EnvironmentReadinessTarget,
  expected: string | null,
  options: {
    pollIntervalMs?: number;
    timeoutMs?: number;
    refreshExpectedSnapshot?: (timeoutMs: number) => Promise<string | null | undefined>;
  } = {},
): Promise<SourceMatch> {
  const probe = findSourceProbe(target);
  if (!probe) return "unavailable";
  const pollIntervalMs = finitePositiveMs(
    options.pollIntervalMs,
    DEFAULT_ENVIRONMENT_POLL_INTERVAL_MS,
  );
  const timeoutMs = finitePositiveMs(options.timeoutMs, DEFAULT_SOURCE_MATCH_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const headers = new Headers({
    "Cache-Control": "no-cache",
    Cookie: `authToken=${target.environmentAccessToken ?? target.apiToken}`,
  });

  const reconciledSnapshots = new Set<string>();
  for (;;) {
    try {
      const response = await fetch(probe.url, {
        method: "GET",
        redirect: "manual",
        headers,
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
      const served = response.headers.get(SOURCE_SNAPSHOT_HEADER);
      const answered = response.status >= 200 && response.status < 400;
      await cancelResponseBody(response);
      if (answered && served === null) return "unavailable";
      if (
        answered && served !== null && served !== expected &&
        !reconciledSnapshots.has(served) && options.refreshExpectedSnapshot
      ) {
        // The API can write its resolved pins to `veryfront.dependencies.lock`
        // after the initial branch read. Only a fresh branch that still
        // validates against the receipt may replace that expectation; a served
        // header alone never proves provenance.
        // A completed read can still precede pin or provenance publication.
        // Only a read that validates the served fingerprint reconciles it.
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) return "unconfirmed";
        // `undefined` means the read itself failed (control-plane outage), which
        // says nothing about the source: keep the expectation already proven.
        // `null` means the branch no longer matches the receipt.
        const refreshed = await options.refreshExpectedSnapshot(remainingMs);
        if (refreshed !== undefined) {
          if (refreshed === served) reconciledSnapshots.add(served);
          expected = refreshed;
        }
      }
      if (answered && served === expected && Date.now() <= deadline) return "confirmed";
    } catch {
      // A dropped poll is retried until the deadline like a stale answer.
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return "unconfirmed";
    await wait(Math.min(pollIntervalMs, remainingMs));
  }
}

export async function waitForEnvironmentReady(
  target: EnvironmentReadinessTarget,
  options: { pollIntervalMs?: number; timeoutMs?: number } = {},
): Promise<EnvironmentReadiness> {
  const pollIntervalMs = options.pollIntervalMs === undefined ||
      !Number.isFinite(options.pollIntervalMs)
    ? DEFAULT_ENVIRONMENT_POLL_INTERVAL_MS
    : Math.max(1, Math.trunc(options.pollIntervalMs));
  const timeoutMs = options.timeoutMs === undefined || !Number.isFinite(options.timeoutMs)
    ? DEFAULT_ENVIRONMENT_TIMEOUT_MS
    : Math.max(1, Math.trunc(options.timeoutMs));
  const deadline = Date.now() + timeoutMs;
  const probes = buildEnvironmentReadinessProbes(target);
  let servedBy: EnvironmentReadiness | null = null;
  let gatedBy: EnvironmentReadiness | null = null;

  for (const probe of probes) {
    const headers = new Headers({ "Cache-Control": "no-cache" });
    if (probe.authenticate) {
      headers.set("Cookie", `authToken=${target.environmentAccessToken ?? target.apiToken}`);
    }
    let lastResponse = "no response";
    let lastConnectAttempt: ProbeConnectAttempt | undefined;

    for (;;) {
      let response: Response | undefined;
      try {
        response = await fetch(probe.url, {
          method: "GET",
          redirect: "manual",
          headers,
          signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        });
      } catch (error) {
        // The last poll sleeps up to the deadline, so its fetch gets almost no
        // time and aborts. That abort says nothing new and must not replace the
        // cause an earlier attempt of this probe already recorded.
        if (!isProbeDeadlineAbort(error) || lastResponse === "no response") {
          lastResponse = describeProbeFailure(error);
          lastConnectAttempt = findProbeConnectAttempt(error);
        }
      }

      if (response) {
        lastResponse = `HTTP ${response.status}`;
        // The host answered, so the address an earlier attempt could not reach
        // no longer explains anything.
        lastConnectAttempt = undefined;
        const signInRedirect = isSignInRedirect(response, probe.url);
        const authenticationChallenge = signInRedirect ||
          response.status === 401 ||
          response.status === 403;
        const served = response.status >= 200 && response.status < 300 ||
          response.status >= 300 && response.status < 400 && !signInRedirect;
        const gated = !served && probe.acceptAuthenticationChallenge && authenticationChallenge;
        const ready = served || gated;
        await cancelResponseBody(response);

        if (ready) {
          if (served) servedBy = { kind: "served" };
          else if (gated && !gatedBy) {
            gatedBy = { kind: "gated", url: probe.url, status: response.status };
          }
          break;
        }
        if (authenticationChallenge) {
          // A bare Error here reaches the operator as `unknown-error`.
          throw DEPLOYMENT_ERROR.create({
            detail: describeAuthenticationChallenge(
              probe,
              response.status,
              signInRedirect,
              target.retry,
            ),
            context: { url: probe.url, status: response.status },
          });
        }
        if (!isTransientEnvironmentStatus(response.status)) {
          throw DEPLOYMENT_ERROR.create({
            detail:
              `Environment URL ${probe.url} returned HTTP ${response.status}. Check the environment configuration and ${
                retryInstruction(target.retry ?? "deploy")
              }.`,
            context: { url: probe.url, status: response.status },
          });
        }
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        const { remedy, peerAddress } = describeReadinessTimeoutRemedy({
          attempt: lastConnectAttempt,
          retry: target.retry ?? "deploy",
          advice: target.retry === "up"
            ? "Check the project in Studio and run veryfront up again."
            : "Check the deployment and run deploy again.",
        });
        throw DEPLOYMENT_ERROR.create({
          detail: `Environment URL ${probe.url} did not become ready within ${
            Math.ceil(timeoutMs / 1000)
          }s (last response: ${lastResponse}). ${remedy}`,
          context: peerAddress === undefined
            ? { url: probe.url, timeoutMs }
            : { url: probe.url, timeoutMs, peerAddress },
        });
      }
      await wait(Math.min(pollIntervalMs, remainingMs));
    }
  }

  // Order matters: one probe seeing the app answer outweighs another that only
  // reached the gate. With no probe at all, or, unreachably, a loop that neither
  // broke nor threw, the honest answer is that nothing was checked, never that
  // the app served.
  if (servedBy) return servedBy;
  if (gatedBy) return gatedBy;
  return { kind: "unprobed" };
}

/**
 * The remedy that actually changes the probe credential for this token source.
 *
 * `veryfront login` only helps when nothing outranks the stored session.
 * `resolveApiTokenForMode` in `cli/shared/config.ts` resolves a shell
 * `VERYFRONT_API_TOKEN` and a `veryfront.json` `apiToken` ahead of the token
 * store, so for those two sources signing in leaves the next deploy gated the
 * same way. Naming the overriding key is the only step an operator can act on.
 */
function getProbeCredentialRemedy(
  source: ResolvedConfig["apiTokenSource"],
  retry: ReadinessRetry,
): string {
  const again = retryInstruction(retry);
  if (source === "env") {
    return `${veryfrontApiCredentialEnvName()} is set in this shell and is resolved ahead of any stored session, so veryfront login does not change what the probe sends. Open the URL signed in, or unset that variable, run veryfront login, and ${again}, to confirm the app responds.`;
  }
  if (source === "config-file") {
    return `The apiToken in veryfront.json is resolved ahead of any stored session, so veryfront login does not change what the probe sends. Open the URL signed in, or remove that token, run veryfront login, and ${again}, to confirm the app responds.`;
  }
  return `Open the URL signed in, or run veryfront login and ${again}, to confirm the app responds.`;
}

/**
 * The signal a deploy owes an operator when it never saw the app answer.
 *
 * Failing here is wrong, because the deployment is committed and verified, and
 * a protected environment challenging an API key is the expected case for CI.
 * Reporting it as a verified URL is what let a permanently-503 app deploy with
 * a green tick and no signal at all.
 */
function getEnvironmentUrlWarning(
  readiness: EnvironmentReadiness,
  apiTokenSource: ResolvedConfig["apiTokenSource"],
  access: EnvironmentAccess,
  retry: ReadinessRetry,
): string | null {
  if (readiness.kind !== "gated") return null;
  const published = retry === "up" ? "Source pushed" : "Deployment committed";
  const prefix = `${published}, but ${readiness.url} was never observed serving this app:`;
  if (access.kind === "exchanged") {
    return `${prefix} the access gate refused the environment access token with HTTP ${readiness.status}. Check that the API key owner is a member of this project, or open the URL signed in, to confirm the app responds.`;
  }
  if (access.kind === "unavailable") {
    const remedy = access.failure === "refused"
      ? "Use an API key for this project whose owner can read it, or open the URL signed in, to confirm the app responds."
      : getProbeCredentialRemedy(apiTokenSource, retry);
    return `${prefix} the access gate answered HTTP ${readiness.status} and ${
      describeEnvironmentAccessFailure(access)
    }. ${remedy}`;
  }
  return `${prefix} the access gate answered HTTP ${readiness.status} and this CLI has no session credential to probe past it. ${
    getProbeCredentialRemedy(apiTokenSource, retry)
  }`;
}

function getDeploymentRoutingConvergenceWarning(deployment: DeployDeployment): string | null {
  const convergence = deployment.routingConvergence;
  if (!convergence) return null;

  if (
    convergence.status === "converged" &&
    convergence.recipients > 0 &&
    convergence.acknowledged >= convergence.recipients
  ) {
    return null;
  }

  return `Deployment ${deployment.id} committed, but data-plane routing convergence was not confirmed; bounded cache expiry remains the recovery path`;
}

function createDeployResult({
  verification,
  release,
  environment,
  deployment,
  environmentUrl,
  readiness,
  config,
  branch,
}: {
  verification: DeploymentVerification;
  release: DeployRelease;
  environment: DeployEnvironment;
  deployment: DeployDeployment;
  environmentUrl: string;
  readiness: EnvironmentReadiness;
  config: ResolvedConfig;
  branch: string;
}): DeployResult {
  return {
    projectId: verification.projectId,
    projectSlug: verification.projectSlug,
    release: {
      id: verification.releaseId,
      name: release.name,
      version: verification.releaseVersion,
    },
    environment: verification.environmentName,
    environmentId: verification.environmentId,
    deploymentId: verification.deploymentId,
    url: environmentUrl,
    urlVerification: readiness.kind,
    protected: environment.protected,
    routingConvergence: deployment.routingConvergence as DeploymentRoutingConvergence | undefined ??
      null,
    commitSha: verification.commitSha,
    sourceDigest: verification.sourceDigest,
    controlPlane: controlPlaneFromConfig(config),
    branch,
  };
}

function controlPlaneFromConfig(config: ResolvedConfig): string {
  const url = new URL(config.apiUrl);
  const pathname = url.pathname.replace(/(?<!\/)\/+$/, "");
  return `${url.origin}${pathname}`;
}

function dryRunPlan(input: {
  branch: string;
  project: ProjectTarget | null;
  projectSlug: string;
  environmentName: string;
  environment: DeployEnvironment | null;
  controlPlane: DeployControlPlane;
  bootstrapPush: boolean;
  liveSource: boolean;
}): DeployPlan {
  return {
    branch: input.branch,
    projectId: input.project?.id ?? null,
    projectSlug: input.project?.slug ?? input.projectSlug,
    environment: input.environmentName,
    environmentId: input.environment?.id ?? null,
    controlPlane: input.controlPlane.controlPlane,
    plannedActions: [
      ...(input.project ? [] : ["create-project" as const]),
      ...(input.bootstrapPush ? ["push-source" as const] : []),
      ...(input.liveSource ? [] : ["create-release" as const, "deploy" as const]),
    ],
  };
}

export function createDeployProject(options: {
  polling?: DeployPollingPolicy;
  controlPlaneFactory?: (config: ResolvedConfig) => DeployControlPlane;
  observeSource?: typeof observeLocalSource;
  /** Source push override for tests; production uses `pushCommand`. */
  pushSource?: typeof pushCommand;
} = {}): DeployProject {
  const polling = options.polling ?? {};
  const createControlPlane = options.controlPlaneFactory ?? createHttpDeployControlPlane;
  const observeSource = options.observeSource ?? observeLocalSource;
  const pushSource = options.pushSource ?? pushCommand;

  return {
    async execute(unresolvedRequest, observer) {
      const request = {
        ...unresolvedRequest,
        projectDir: resolve(unresolvedRequest.projectDir),
      };
      if (request.projectSlug && request.source.kind === "ensure-pushed") {
        throw DEPLOYMENT_ERROR.create({
          detail:
            `An explicit projectSlug requires source { kind: "already-pushed" }: request-scoped deploys never push local sources. Run veryfront push first, or omit projectSlug to deploy the locally configured project.`,
        });
      }
      const liveSource = request.publish === "live-source";
      // Preview renders main at <slug>.preview.veryfront.com. Probing that URL
      // after pushing another branch would verify main, not the pushed branch.
      if (liveSource && (request.branch ?? "main") !== "main") {
        throw DEPLOYMENT_ERROR.create({
          detail:
            `Live-source publishing only publishes "main" to Preview, not "${request.branch}". Run veryfront push --branch ${request.branch} to update that branch's preview.`,
          context: { branch: request.branch },
        });
      }
      if (liveSource && !isLivePreviewEnvironmentName(request.environment)) {
        throw DEPLOYMENT_ERROR.create({
          detail:
            `Live-source publishing only targets the "${LIVE_PREVIEW_ENVIRONMENT}" environment, not "${request.environment}". Deploy a release to other environments.`,
          context: { environmentName: request.environment },
        });
      }
      // Refused before any push, release, or build: the API rejects the
      // deployment at the very end, after every other step has already run.
      if (!liveSource && isLivePreviewEnvironmentName(request.environment)) {
        throw PREVIEW_DEPLOYMENT_NOT_ALLOWED.create({
          detail:
            `Preview renders the latest push to main, so it accepts no release deployments. ` +
            "Run veryfront push --branch main to update Preview, or deploy to staging or production with veryfront deploy --env production.",
          context: { environmentName: request.environment },
        });
      }
      const environmentConfig = await step(
        observer,
        "resolve-config",
        async () => {
          // Naming a project deploys what that project already has, so the
          // working directory is not the source under review and its config
          // must not decide this deploy.
          if (request.projectSlug === undefined) {
            await assertConfigIsDeployable(request.projectDir);
          }
          return await getEnvironmentConfig();
        },
      );
      const receipt = await readPushReceipt(request.projectDir);
      const branch = request.branch ?? "main";
      const setup = await ensureProjectLinkedForDeploy(
        request.projectDir,
        environmentConfig,
        receipt,
        request.mode,
        createControlPlane,
        request.projectSlug,
        request.inferredProject,
      );
      let { config, controlPlane, project } = setup;
      // Whether this directory is the source of the project being deployed.
      // Every caller it is true for verifies it, whether or not it also pushes.
      const verifyLocalSource = request.source.kind === "ensure-pushed" ||
        request.source.verifyLocalSource === true;
      // Refresh decisions and dry runs need source evidence before target
      // resolution. A normal apply reads it only at the final source gate.
      const observeBeforeTarget = request.source.kind === "ensure-pushed" &&
        (request.source.refreshStaleSource === true || request.mode === "dry-run");
      const localSource = observeBeforeTarget ? await observeSource(request.projectDir) : null;
      const bootstrapPushKind = resolveBootstrapPush(
        receipt,
        request.source,
        localSource,
        {
          controlPlane: config.apiUrl,
          branch,
          projectId: project?.id ?? null,
          projectSlug: project?.slug ?? null,
        },
      );
      if (bootstrapPushKind === "bootstrap" && project) {
        await refuseBootstrapPushToRelinkedProject(request.projectDir, project);
      }
      const bootstrapPush = bootstrapPushKind !== "none";

      if (request.mode === "dry-run" && !project) {
        return {
          kind: "dry-run",
          plan: dryRunPlan({
            branch,
            project,
            projectSlug: setup.plannedProjectSlug,
            environmentName: request.environment,
            environment: null,
            controlPlane,
            bootstrapPush,
            liveSource,
          }),
        };
      }

      if (bootstrapPush) {
        await step(observer, "push-source", async () => {
          const isRefresh = bootstrapPushKind === "refresh" ||
            bootstrapPushKind === "refresh-preserving-remote";
          const refreshWithoutGit = bootstrapPushKind === "refresh" &&
            localSource?.gitSource.repositoryAvailable === false;
          const refreshWithCommit = isRefresh &&
            localSource?.gitSource.commitSha !== null;
          await pushSource({
            projectDir: request.projectDir,
            branch,
            // Only the very first push of a project has no receipt to
            // reconcile against, so only it may write the branch outright.
            // Refreshing an established push keeps normal remote-conflict
            // checks. Git-backed refreshes discover tracked deletions inside
            // the push snapshot, preserving intentional remote-only files.
            // A directory outside Git has no deletion ownership evidence, so
            // its local source is authoritative and the refresh fully prunes.
            force: bootstrapPushKind === "bootstrap",
            prune: refreshWithoutGit,
            discoverDeletedGitPaths: refreshWithCommit,
            expectedCommitSha: isRefresh ? localSource?.gitSource.commitSha : undefined,
            expectedRepositoryAvailable: isRefresh
              ? localSource?.gitSource.repositoryAvailable
              : undefined,
            dryRun: request.mode === "dry-run",
            quiet: true,
            // This deploy already settled the inferred reference (created,
            // confirmed, or linked it). A dry run links nothing, so the push
            // would otherwise meet the same folder name and refuse it.
            ...(setup.inferredReferenceSettled
              ? { inferredProject: () => Promise.resolve(true) }
              : {}),
          });
        });
        config = await resolveConfigWithAuth(request.projectDir, environmentConfig);
        controlPlane = createControlPlane(config);
      }

      // Read from the project directory, before the environment is resolved,
      // because whether this deploy needs a hosted address at all decides
      // whether an unroutable environment name is fatal to it.
      const expectedPageRoutes = await collectProjectPageRoutes(request.projectDir);
      const readinessRoute = expectedPageRoutes.all.find((route) => !route.includes("[")) ?? null;

      const environment = await step(observer, "resolve-target", async () => {
        if (!project) project = await controlPlane.getProject(projectApiReference(config));
        const resolvedEnvironment = await controlPlane.getEnvironment(
          project.id,
          request.environment,
        );
        if (!resolvedEnvironment) {
          throw ENVIRONMENT_NOT_FOUND.create({
            detail: `Environment "${request.environment}" not found`,
          });
        }
        assertProjectOwnership("Environment", resolvedEnvironment, project.id);
        // Only a deploy that will ask the platform for a page address depends on
        // the name resolving. A project with no static page route sends no
        // readiness probe at all, so its deploy never touches the synthesised
        // host and must not be refused for a name it never resolves. When the
        // address is needed this still runs before any release or deployment
        // exists, so an unreachable target costs one API call rather than a full
        // deploy and a readiness window.
        if (readinessRoute !== null) assertEnvironmentIsReachable(resolvedEnvironment);
        return resolvedEnvironment;
      });

      if (request.mode === "dry-run") {
        // Naming a project also makes the source already-pushed, which would
        // otherwise skip this check: the dry run then reported a deploy that
        // the byte-identical apply refused, because the apply compares the
        // receipt against the named project. A caller that skips the upload but
        // still owns this directory verifies its source in both modes.
        if (
          !bootstrapPush &&
          (verifyLocalSource || request.projectSlug !== undefined)
        ) {
          const verifiedLocalSource = verifyLocalSource
            ? localSource ?? await observeSource(request.projectDir)
            : localSource;
          await resolvePushedSource({
            projectDir: request.projectDir,
            controlPlane: config.apiUrl,
            projectId: project!.id,
            projectSlug: project!.slug,
            branch,
            enforceWorkingTreeClean: verifyLocalSource,
            local: verifiedLocalSource,
          });
        }
        return {
          kind: "dry-run",
          plan: dryRunPlan({
            branch,
            project,
            projectSlug: setup.plannedProjectSlug,
            environmentName: request.environment,
            environment,
            controlPlane,
            bootstrapPush,
            liveSource,
          }),
        };
      }

      const source = await step(observer, "verify-source", async () => {
        return await resolvePushedSource({
          projectDir: request.projectDir,
          controlPlane: config.apiUrl,
          projectId: project!.id,
          projectSlug: project!.slug,
          branch,
          enforceWorkingTreeClean: verifyLocalSource,
          // Resolve the receipt first, then read the tree at the final gate. A
          // push rewrites the receipt, and a refresh decision may have preceded
          // route and target work.
          local: null,
          observeSource,
        });
      });

      /** Probes the environment URL and warns when only its access gate answered. */
      const waitForEnvironmentUrl = async (
        projectSlug: string,
        retry: ReadinessRetry,
      ) => {
        const environmentUrl = buildReadyEnvironmentUrl(
          buildEnvironmentUrl(projectSlug, environment),
          readinessRoute,
          retry,
        );
        let access: EnvironmentAccess = { kind: "session" };
        const readiness = await step(
          observer,
          "wait-environment-url",
          async () => {
            if (environment.protected) {
              access = await resolveEnvironmentAccess(controlPlane, config.apiToken, {
                projectId: project!.id,
                environmentName: environment.name,
              });
            }
            return waitForEnvironmentReady({
              projectId: project!.id,
              projectSlug,
              environmentId: environment.id,
              environmentName: environment.name,
              url: environmentUrl,
              route: readinessRoute,
              protected: environment.protected,
              apiToken: config.apiToken,
              retry,
              ...(access.kind === "exchanged" ? { environmentAccessToken: access.token } : {}),
            }, {
              pollIntervalMs: polling.environmentPollIntervalMs,
              timeoutMs: polling.environmentTimeoutMs,
            });
          },
        );

        const urlWarning = getEnvironmentUrlWarning(
          readiness,
          config.apiTokenSource,
          access,
          retry,
        );
        if (urlWarning) {
          await emit(observer, {
            kind: "warning",
            code: "environment-url-unverified",
            message: urlWarning,
          });
        }
        // `access` is assigned inside the step callback, which narrowing cannot see.
        return { environmentUrl, readiness, access: access as EnvironmentAccess };
      };

      if (liveSource) {
        // A protected Preview with a static page can expose a fingerprint.
        // Verify the branch against the receipt before comparing that value.
        // No probeable page means there is no reason to download the branch.
        const sourceMatchBudgetMs = finitePositiveMs(
          polling.sourceMatchTimeoutMs,
          DEFAULT_SOURCE_MATCH_TIMEOUT_MS,
        );
        const beforeBranchRead = Date.now();
        const expectedSnapshot = environment.protected && readinessRoute !== null
          ? await captureBranchSourceSnapshot({
            controlPlane,
            project: project!,
            branch,
            sourceDigest: source.sourceDigest,
            projectDir: request.projectDir,
            timeoutMs: sourceMatchBudgetMs,
          })
          : undefined;
        // One budget covers reading the branch and polling Preview; the
        // environment wait in between carries its own.
        const pollBudgetMs = sourceMatchBudgetMs - (Date.now() - beforeBranchRead);
        const { environmentUrl, readiness, access } = await waitForEnvironmentUrl(
          project!.slug,
          "up",
        );
        const sourceMatch = await confirmLiveSource({
          expectedSnapshot,
          refreshExpectedSnapshot: (timeoutMs) =>
            captureBranchSourceSnapshot({
              controlPlane,
              project: project!,
              branch,
              sourceDigest: source.sourceDigest,
              projectDir: request.projectDir,
              timeoutMs,
            }),
          readiness,
          target: {
            projectId: project!.id,
            projectSlug: project!.slug,
            environmentId: environment.id,
            environmentName: environment.name,
            url: environmentUrl,
            route: readinessRoute,
            protected: environment.protected,
            apiToken: config.apiToken,
            retry: "up",
            ...(access.kind === "exchanged" ? { environmentAccessToken: access.token } : {}),
          },
          pollIntervalMs: polling.environmentPollIntervalMs,
          timeoutMs: pollBudgetMs,
        });

        return {
          kind: "live-source",
          result: {
            projectId: project!.id,
            projectSlug: project!.slug,
            environment: environment.name,
            environmentId: environment.id,
            url: environmentUrl,
            // A 2xx proves the Preview answers, not that it serves this push;
            // sourceMatch is what ties the response to the pushed source.
            urlVerification: readiness.kind === "served" ? "responded" : readiness.kind,
            sourceMatch,
            protected: environment.protected,
            commitSha: source.commitSha,
            sourceDigest: source.sourceDigest,
            controlPlane: controlPlaneFromConfig(config),
            branch,
          },
        };
      }

      const release = await step(observer, "create-release", async () => {
        const created = await controlPlane.createRelease(project!.id, {
          ...(request.releaseName ? { name: request.releaseName } : {}),
          branch,
        });
        if (!created.version) {
          throw RELEASE_MISSING_VERSION.create({ detail: `Release ${created.id} has no version` });
        }
        return created;
      });

      const verifiedRelease = await step(
        observer,
        "verify-release-source",
        async () =>
          verifyReleaseSource(controlPlane, project!.id, {
            projectId: project!.id,
            releaseId: release.id,
            releaseName: release.name,
            commitSha: source.commitSha,
            sourceDigest: source.sourceDigest,
          }),
      );

      await step(observer, "wait-release-assets", async () => {
        await waitForReleaseAssetManifest(controlPlane, project!.slug, release.id, {
          expectedRoutes: expectedPageRoutes.all,
          serverOnlyRoutes: expectedPageRoutes.serverOnly,
          pollIntervalMs: polling.assetManifestPollIntervalMs,
          timeoutMs: polling.assetManifestTimeoutMs,
        });
      });

      const deployment = await step(
        observer,
        "create-deployment",
        async () => {
          try {
            return await controlPlane.createDeployment(project!.id, {
              releaseId: release.id,
              environmentId: environment.id,
            });
          } catch (error) {
            throw classifyPreviewDeploymentRefusal(error, environment.name);
          }
        },
      );

      const verification = await step(
        observer,
        "verify-deployment",
        async () =>
          verifyDeployment(controlPlane, project!.id, {
            projectId: project!.id,
            projectSlug: project!.slug,
            environmentId: environment.id,
            environmentName: request.environment,
            releaseId: release.id,
            releaseName: release.name,
            deploymentId: deployment.id,
            commitSha: source.commitSha,
            sourceDigest: source.sourceDigest,
          }, { verifiedRelease }),
      );

      const { environmentUrl, readiness } = await waitForEnvironmentUrl(
        verification.projectSlug,
        "deploy",
      );

      const warning = getDeploymentRoutingConvergenceWarning(deployment);
      if (warning) {
        await emit(observer, {
          kind: "warning",
          code: "routing-convergence-unconfirmed",
          message: warning,
        });
      }

      return {
        kind: "deployed",
        result: createDeployResult({
          verification,
          release,
          environment,
          deployment,
          environmentUrl,
          readiness,
          config,
          branch,
        }),
      };
    },
  };
}
