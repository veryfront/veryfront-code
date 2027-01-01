/**
 * Project Resolution
 *
 * The single owner of "which project does this directory target, and does it
 * exist on the control plane?". One request carries the project directory, the
 * resolved config, where the project reference came from, and a client seam;
 * it settles into one typed outcome (existing, created, or planned-create).
 * Callers are presentation adapters: they own their own message wording and
 * spinners, this module owns the decision and the one persisted link format
 * (`.veryfront/project.json`).
 *
 * @module cli/shared/project-resolution
 */

import { createFileSystem } from "veryfront/internal/platform";
import { join } from "veryfront/internal/platform/path";
import { PROJECT_LINK_STALE, VeryfrontError } from "veryfront/internal/errors";
import type { ProjectReferenceSource, ResolvedConfig } from "./config.ts";
import { readProjectLink, writeProjectLink } from "./project-link.ts";
import type { SignedInAccount } from "./signed-in-account.ts";
import { normalizeProjectSlug } from "./slug.ts";

/** A project as the control plane identifies it. */
export interface ProjectTargetRef {
  id: string;
  slug: string;
}

/**
 * The one seam between resolution and the control plane. Adapters wire this
 * over whichever transport they already hold (deploy control plane, CLI API
 * client, demo token); tests wire an in-memory fake.
 */
export interface ProjectResolutionClient {
  getProject(reference: string): Promise<ProjectTargetRef>;
  reserveSlug(
    slug: string,
    options: { allowAlternativeSlug: boolean },
  ): Promise<{ slug: string; projectId: string }>;
}

export interface ProjectResolutionRequest {
  projectDir: string;
  config: ResolvedConfig;
  source: ProjectReferenceSource;
  client: ProjectResolutionClient;
  /** Plan only: never reserve a slug, never write a project link. */
  dryRun?: boolean;
  /**
   * What to do when a named (non-inferred) reference is not found remotely:
   * create the project (push) or report it (deploy). Defaults to reporting.
   */
  createMissingReference?: boolean;
  /** Defaults to true only for inferred references. */
  allowAlternativeSlug?: boolean;
  /**
   * What an inferred reference (the folder or package name) may do. Without
   * it, resolution throws {@link UnlinkedProjectError}: a folder name names a
   * project only by chance, so no command may act on it unasked.
   */
  inferredProject?: InferredProjectPolicy;
  /**
   * The id of the signed-in account, recorded in a link this resolution
   * writes. Called only when a link is written; null records none.
   */
  linkAccountId?: () => Promise<string | null>;
}

/** The project an inferred reference would use, offered for confirmation. */
export interface InferredProjectChoice {
  slug: string;
  /** The caller's project with that slug, or null when it would be created. */
  existing: ProjectTargetRef | null;
}

/**
 * How an inferred reference is settled. `"create"` creates the project, and
 * only commands whose job is to create one (`up`, `demo`) pass it. A function
 * asks: it receives the project the slug would use and returns whether to use
 * it.
 */
export type InferredProjectPolicy =
  | "create"
  | ((choice: InferredProjectChoice) => Promise<boolean>);

/**
 * No project is linked to the directory and the caller did not settle the
 * inferred slug. Adapters translate this into their own wording.
 */
export class UnlinkedProjectError extends Error {
  constructor(
    readonly inferredSlug: string,
    /** True when a confirmation was offered and declined. */
    readonly declined: boolean,
  ) {
    super(`No project is linked to this directory (inferred "${inferredSlug}").`);
    this.name = "UnlinkedProjectError";
  }
}

export type ProjectResolutionOutcome =
  | {
    kind: "existing";
    config: ResolvedConfig;
    project: ProjectTargetRef;
    persisted: boolean;
  }
  | {
    kind: "created";
    config: ResolvedConfig;
    project: ProjectTargetRef;
    requestedSlug: string;
    persisted: boolean;
  }
  | { kind: "planned-create"; config: ResolvedConfig; plannedSlug: string };

/**
 * A named project reference did not resolve remotely. Adapters translate this
 * into their own wording; the module never phrases user-facing guidance.
 */
export class ProjectReferenceNotFoundError extends Error {
  constructor(
    readonly reference: string,
    readonly source: ProjectReferenceSource,
    readonly byId: boolean,
    /**
     * Both identifiers the directory held, not just the one the lookup used.
     * A link held by id looked the project up by uuid, so without the slug the
     * adapters would name the project by something the user never typed.
     */
    readonly identity: { projectId?: string; projectSlug?: string } = {},
  ) {
    super(`Project "${reference}" was not found.`);
    this.name = "ProjectReferenceNotFoundError";
  }

  get projectId(): string | undefined {
    return this.identity.projectId;
  }

  get projectSlug(): string | undefined {
    return this.identity.projectSlug;
  }
}

/**
 * The one sentence both `up` and `push` print for a reference that no longer
 * resolves. It names every identifier the directory held and where the
 * reference came from, so the two commands cannot drift into naming the same
 * project by different identifiers.
 *
 * When the link recorded the account that wrote it and the signed-in account
 * is known, the two are compared: a link written by another account names a
 * project that account owns, while a link written by this account names a
 * project that was deleted or that it can no longer see. The detail never
 * names either account: it reaches logs, --json output and CI, so only
 * `veryfront whoami`, run on purpose, shows who is signed in.
 */
export function describeStaleProjectReference(
  error: ProjectReferenceNotFoundError,
  accounts: { signedIn?: SignedInAccount | null; linkAccountId?: string } = {},
): string {
  const slug = error.projectSlug;
  const id = error.projectId;
  // A reference that is only an id records the same string as both, and
  // `"x" (x)` reads as two projects.
  const name = slug && id && slug !== id
    ? `"${slug}" (${id})`
    : `"${slug ?? id ?? error.reference}"`;
  const lead = `Project ${name} was not found. The reference came from ${error.source.name}; `;
  const signedIn = accounts.signedIn;
  if (signedIn && accounts.linkAccountId && accounts.linkAccountId !== signedIn.id) {
    return lead + "the link was made by an account other than the one you are logged in as, " +
      "so the project probably belongs to that account. Run veryfront whoami to see which " +
      "account you are logged in as.";
  }
  if (signedIn && accounts.linkAccountId) {
    return lead + "the link was made by the account you are logged in as, so the project " +
      "was deleted or this account can no longer see it.";
  }
  return lead + "the project may have been deleted, or it may belong to an account other " +
    "than the one you are logged in as.";
}

/**
 * The classified error `push` and Deploy Execution raise for a local link
 * whose project cannot be found. It compares the signed-in account with the
 * account the link recorded, when both are known; both lookups are best
 * effort and never replace this error with another.
 */
export async function staleProjectLinkError(
  error: ProjectReferenceNotFoundError,
  projectDir: string,
  signedInAccount: () => Promise<SignedInAccount | null>,
): Promise<VeryfrontError> {
  const [signedIn, link] = await Promise.all([
    signedInAccount().catch(() => null),
    readProjectLink(projectDir).catch(() => null),
  ]);
  const linkAccountId = link && link.projectId === error.projectId ? link.accountId : undefined;
  return PROJECT_LINK_STALE.create({
    detail: describeStaleProjectReference(error, {
      signedIn,
      ...(linkAccountId ? { linkAccountId } : {}),
    }),
    context: staleProjectReferenceContext(error),
    cause: error,
  });
}

/**
 * The refusal `push` and `deploy` print in a folder with no linked project,
 * when nobody can be asked or the answer was no. `veryfront up` stays the
 * command that creates a project.
 */
export function unlinkedProjectMessage(command: "push" | "deploy"): string {
  const existing = command === "push"
    ? "push to an existing project"
    : "deploy an existing project";
  return "No Veryfront project is linked to this folder. " +
    `Run veryfront up to create one, or pass --project <slug> to ${existing}.`;
}

/** The question `push` and `deploy` ask before they use an inferred slug. */
export function inferredProjectQuestion(
  command: "push" | "deploy",
  choice: InferredProjectChoice,
): string {
  const lead = "No Veryfront project is linked to this folder.";
  if (!choice.existing) return `${lead} Create project "${choice.slug}"?`;
  return command === "push"
    ? `${lead} Push to your existing project "${choice.existing.slug}"?`
    : `${lead} Deploy your existing project "${choice.existing.slug}"?`;
}

/** The structured identity both adapters attach to the rendered error. */
export function staleProjectReferenceContext(
  error: ProjectReferenceNotFoundError,
): Record<string, unknown> {
  return {
    reference: error.reference,
    ...(error.projectId ? { projectId: error.projectId } : {}),
    ...(error.projectSlug ? { projectSlug: error.projectSlug } : {}),
    source: error.source.kind,
    sourceName: error.source.name,
  };
}

/** The reference to look a project up by: its id when known, else its slug. */
export function projectApiReference(config: ResolvedConfig): string {
  return config.projectId ?? config.projectSlug;
}

/** Only directory-owned references earn a persisted local project link. */
export function shouldPersistProjectLink(source: ProjectReferenceSource): boolean {
  return source.kind === "inferred" || source.kind === "local-link";
}

/**
 * Whether `source` is the local link: the link itself, or the veryfront.json
 * slug that `up` and `push` write with it. A project such a reference cannot
 * find is a stale link, which `veryfront link` replaces.
 */
export function isLocalLinkReference(source: ProjectReferenceSource): boolean {
  return source.kind === "local-link" ||
    (source.kind === "json-config" && source.mirrorsLocalLink === true);
}

/** Only an inferred slug may be silently replaced by an available alternative. */
export function canPersistAlternativeSlug(source: ProjectReferenceSource): boolean {
  return source.kind === "inferred";
}

export function getErrorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

/**
 * Write `.veryfront/project.json` and fold the resolved identity into config.
 * A `requiresPush` mark for the same project survives the rewrite.
 */
export async function persistProjectLink<T extends { apiUrl: string }>(
  projectDir: string,
  config: T,
  project: ProjectTargetRef,
  accountId?: string | null,
): Promise<T & { projectId: string; projectSlug: string }> {
  await writeProjectLink(projectDir, {
    controlPlane: config.apiUrl,
    projectId: project.id,
    projectSlug: project.slug,
    ...(accountId ? { accountId } : {}),
  });
  return { ...config, projectId: project.id, projectSlug: project.slug };
}

/** The slug a directory suggests: its package name, else its own name. */
export async function inferProjectSlugFromDirectory(projectDir: string): Promise<string> {
  const fs = createFileSystem();
  const packagePath = join(projectDir, "package.json");

  try {
    if (await fs.exists(packagePath)) {
      const pkg = JSON.parse(await fs.readTextFile(packagePath)) as { name?: string };
      if (pkg.name) return normalizeProjectSlug(pkg.name);
    }
  } catch {
    // Fall back to the directory name below.
  }

  const dirName = projectDir.split(/[/\\]/).filter(Boolean).pop() ?? "my-app";
  return normalizeProjectSlug(dirName);
}

/**
 * What a user can do about a slug that is already taken, phrased against the
 * place the slug came from.
 */
export function slugConflictAction(source: ProjectReferenceSource): string {
  switch (source.kind) {
    case "argument":
      return "Use a different --project value";
    case "environment":
      return "Update or remove VERYFRONT_PROJECT_SLUG";
    case "module-config":
      return `Update projectSlug in ${source.name}`;
    case "tenant-environment":
      return `Update or remove ${source.name}`;
    case "json-config":
    case "inferred":
      return "Choose a different project slug";
    case "local-link":
      return "Relink this project";
  }
}

/**
 * The account id a new link to `projectId` written for `request` records. A
 * rewrite of a link to the same project keeps what it recorded (see
 * writeProjectLink), so the lookup runs only when the directory is linked to
 * a project for the first time, never on every push. A failed lookup records
 * none.
 */
async function linkAccountId(
  request: ProjectResolutionRequest,
  projectId: string,
): Promise<string | null> {
  if (!request.linkAccountId) return null;
  try {
    const current = await readProjectLink(request.projectDir);
    if (current?.projectId === projectId) return null;
    return await request.linkAccountId();
  } catch {
    return null;
  }
}

async function createProject(
  request: ProjectResolutionRequest,
  allowAlternativeSlug: boolean,
): Promise<ProjectResolutionOutcome> {
  const { projectDir, config, source, client, dryRun = false } = request;
  const requestedSlug = config.projectSlug;
  const reserved = await client.reserveSlug(requestedSlug, { allowAlternativeSlug });
  const reservedConfig = { ...config, projectSlug: reserved.slug };
  const project = reserved.projectId
    ? { id: reserved.projectId, slug: reserved.slug }
    : await client.getProject(reserved.slug);

  const persisted = shouldPersistProjectLink(source) && !dryRun;
  return {
    kind: "created",
    config: persisted
      ? await persistProjectLink(
        projectDir,
        reservedConfig,
        project,
        await linkAccountId(request, project.id),
      )
      : {
        ...reservedConfig,
        projectId: project.id,
        projectSlug: project.slug,
      },
    project,
    requestedSlug,
    persisted,
  };
}

async function findProject(
  client: ProjectResolutionClient,
  reference: string,
): Promise<ProjectTargetRef | null> {
  try {
    return await client.getProject(reference);
  } catch (error) {
    if (error instanceof VeryfrontError) throw error;
    if (getErrorStatus(error) === 404) return null;
    throw error;
  }
}

/**
 * Ask before an inferred slug is used. The answer names the exact project, so
 * a confirmed create never swaps in an alternative slug, and a confirmed
 * existing project is linked rather than duplicated.
 */
async function resolveConfirmedInferredProject(
  request: ProjectResolutionRequest,
  confirm: (choice: InferredProjectChoice) => Promise<boolean>,
  plannedCreate: ProjectResolutionOutcome,
): Promise<ProjectResolutionOutcome> {
  const { projectDir, config, source, client, dryRun = false } = request;
  const existing = await findProject(client, config.projectSlug);
  if (!await confirm({ slug: config.projectSlug, existing })) {
    throw new UnlinkedProjectError(config.projectSlug, true);
  }
  if (!existing) return dryRun ? plannedCreate : createProject(request, false);

  const persisted = shouldPersistProjectLink(source) && !dryRun;
  return {
    kind: "existing",
    config: persisted
      ? await persistProjectLink(
        projectDir,
        config,
        existing,
        await linkAccountId(request, existing.id),
      )
      : {
        ...config,
        projectId: existing.id,
        projectSlug: existing.slug,
      },
    project: existing,
    persisted,
  };
}

/**
 * Resolve the project this directory targets. An inferred reference is
 * settled by `inferredProject` (create, ask, or refuse); a named reference
 * that no longer exists is created only when the caller opts in.
 */
export async function resolveOrCreateProject(
  request: ProjectResolutionRequest,
): Promise<ProjectResolutionOutcome> {
  const {
    projectDir,
    config,
    source,
    client,
    dryRun = false,
    createMissingReference = false,
  } = request;
  const allowAlternativeSlug = request.allowAlternativeSlug ?? canPersistAlternativeSlug(source);

  const plannedCreate: ProjectResolutionOutcome = {
    kind: "planned-create",
    config,
    plannedSlug: config.projectSlug,
  };

  if (source.kind === "inferred") {
    const policy = request.inferredProject;
    if (policy === "create") {
      // A dry run never reserves a slug, so the create can only be planned.
      return dryRun ? plannedCreate : createProject(request, allowAlternativeSlug);
    }
    if (!policy) throw new UnlinkedProjectError(config.projectSlug, false);
    return await resolveConfirmedInferredProject(request, policy, plannedCreate);
  }

  const reference = projectApiReference(config);
  let project: ProjectTargetRef;
  try {
    project = await client.getProject(reference);
  } catch (error) {
    if (error instanceof VeryfrontError) throw error;
    if (getErrorStatus(error) !== 404) throw error;
    const identity = {
      ...(config.projectId ? { projectId: config.projectId } : {}),
      ...(config.projectSlug ? { projectSlug: config.projectSlug } : {}),
    };
    if (config.projectId) {
      throw new ProjectReferenceNotFoundError(reference, source, true, identity);
    }
    if (!createMissingReference) {
      throw new ProjectReferenceNotFoundError(reference, source, false, identity);
    }
    return dryRun ? plannedCreate : createProject(request, allowAlternativeSlug);
  }

  const persisted = shouldPersistProjectLink(source) && !dryRun;
  return {
    kind: "existing",
    config: persisted
      ? await persistProjectLink(
        projectDir,
        config,
        project,
        await linkAccountId(request, project.id),
      )
      : {
        ...config,
        projectId: project.id,
        projectSlug: project.slug,
      },
    project,
    persisted,
  };
}
