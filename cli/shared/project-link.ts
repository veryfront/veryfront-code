import { isJsonMode } from "./json-output.ts";
import { isNotFoundError, lstat, realPath } from "veryfront/fs";
import { join, relative } from "veryfront/internal/platform/path";

const PROJECT_LINK_VERSION = 1 as const;
const PROJECT_LINK_DIRECTORY = ".veryfront";
const PROJECT_LINK_FILENAME = "project.json";
export const PROJECT_LINK_RELATIVE_PATH = `${PROJECT_LINK_DIRECTORY}/${PROJECT_LINK_FILENAME}`;

export interface ProjectLink {
  version: typeof PROJECT_LINK_VERSION;
  controlPlane: string;
  projectId: string;
  projectSlug: string;
  /** Previously selected slugs of this same canonical project, retained across renames. */
  previousProjectSlugs?: string[];
  /**
   * Set by `veryfront link` and the stale-link recovery in `veryfront up`,
   * which point the directory at a project that already has source of its own.
   * Until `veryfront push` records a receipt for that project, `up` and
   * `deploy` refuse to publish this directory over it.
   */
  requiresPush?: true;
  /**
   * The id of the account that was signed in when the link was written, when
   * the writer knew it. Links written before this field existed have none.
   * When the linked project cannot be found, comparing it with the account
   * signed in now tells a project that belongs to another account apart from
   * one that was deleted or that this account lost access to.
   */
  accountId?: string;
}

function projectLinkPath(projectDir: string): string {
  return join(projectDir, PROJECT_LINK_DIRECTORY, PROJECT_LINK_FILENAME);
}

function projectLinkPathError(): Error {
  return new Error(
    `Veryfront cannot use ${PROJECT_LINK_RELATIVE_PATH} through a symbolic link. Remove the link and run the command again.`,
  );
}

/** A link file that exists but is not valid JSON or not a project link. */
export class InvalidProjectLinkError extends Error {
  constructor() {
    super(
      `Veryfront could not read ${PROJECT_LINK_RELATIVE_PATH}; run veryfront unlink to remove it, then relink this project with veryfront link <slug> or veryfront push.`,
    );
    this.name = "InvalidProjectLinkError";
  }
}

function invalidProjectLinkError(): Error {
  return new InvalidProjectLinkError();
}

async function lstatIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

async function inspectProjectLinkPath(
  projectDir: string,
): Promise<{ directoryExists: boolean; linkExists: boolean }> {
  const directory = join(projectDir, PROJECT_LINK_DIRECTORY);
  const directoryInfo = await lstatIfPresent(directory);
  if (!directoryInfo) return { directoryExists: false, linkExists: false };
  if (directoryInfo.isSymlink) throw projectLinkPathError();
  if (!directoryInfo.isDirectory) {
    throw new Error(`${PROJECT_LINK_DIRECTORY} must be a directory inside the project.`);
  }

  const [canonicalProject, canonicalDirectory] = await Promise.all([
    realPath(projectDir),
    realPath(directory),
  ]);
  if (relative(canonicalProject, canonicalDirectory) !== PROJECT_LINK_DIRECTORY) {
    throw projectLinkPathError();
  }

  const linkInfo = await lstatIfPresent(projectLinkPath(projectDir));
  if (!linkInfo) return { directoryExists: true, linkExists: false };
  if (linkInfo.isSymlink) throw projectLinkPathError();
  if (!linkInfo.isFile) {
    throw new Error(`${PROJECT_LINK_RELATIVE_PATH} must be a file.`);
  }
  return { directoryExists: true, linkExists: true };
}

function normalizeControlPlane(controlPlane: string): string {
  const url = new URL(controlPlane);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("Veryfront control-plane URLs must use HTTP or HTTPS.");
  }
  const pathname = url.pathname.replace(/(?<!\/)\/+$/, "");
  return `${url.origin}${pathname}`;
}

function controlPlanesMatch(left: string, right: string): boolean {
  try {
    return normalizeControlPlane(left) === normalizeControlPlane(right);
  } catch {
    return false;
  }
}

function isProjectLink(value: unknown): value is ProjectLink {
  if (!value || typeof value !== "object") return false;
  const link = value as Record<string, unknown>;
  return link.version === PROJECT_LINK_VERSION &&
    isNonEmptyTrimmedString(link.controlPlane) &&
    isControlPlaneUrl(link.controlPlane) &&
    isNonEmptyTrimmedString(link.projectId) &&
    isNonEmptyTrimmedString(link.projectSlug) &&
    (link.previousProjectSlugs === undefined ||
      (Array.isArray(link.previousProjectSlugs) &&
        link.previousProjectSlugs.every(isNonEmptyTrimmedString))) &&
    (link.requiresPush === undefined || link.requiresPush === true) &&
    (link.accountId === undefined || isNonEmptyTrimmedString(link.accountId));
}

/** Whether `link` was recorded for the control plane `resolvedApiUrl` names. */
export function projectLinkTargetsControlPlane(link: ProjectLink, resolvedApiUrl: string): boolean {
  return controlPlanesMatch(link.controlPlane, resolvedApiUrl);
}

/**
 * Every slug `link` has recorded for its project: the current one and the
 * names it had before a rename. `up` and `push` wrote one of them to
 * veryfront.json, and a rename recorded by connected dev may not have reached
 * that file.
 */
export function projectLinkSlugs(link: ProjectLink): string[] {
  return [link.projectSlug, ...(link.previousProjectSlugs ?? [])];
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

function isControlPlaneUrl(value: string): boolean {
  try {
    normalizeControlPlane(value);
    return true;
  } catch {
    return false;
  }
}

export async function readProjectLink(projectDir: string): Promise<ProjectLink | null> {
  const inspected = await inspectProjectLinkPath(projectDir);
  if (!inspected.linkExists) return null;
  try {
    const value: unknown = JSON.parse(await Deno.readTextFile(projectLinkPath(projectDir)));
    if (isProjectLink(value)) return value;
  } catch {
    throw invalidProjectLinkError();
  }
  throw invalidProjectLinkError();
}

export async function readProjectLinkForControlPlane(
  projectDir: string,
  resolvedApiUrl: string,
): Promise<ProjectLink | null> {
  const link = await readProjectLink(projectDir);
  if (!link) return null;
  if (controlPlanesMatch(link.controlPlane, resolvedApiUrl)) return link;

  throw new Error(
    `Veryfront project link ${PROJECT_LINK_RELATIVE_PATH} targets control plane "${link.controlPlane}", but the resolved API URL is "${resolvedApiUrl}". Relink this project or select a matching API URL.`,
  );
}

/**
 * The valid link already in `projectDir` when it names `projectId`, else null.
 * A file that is not a valid link carries nothing, because it is what the
 * caller is about to replace.
 */
async function existingLinkFor(projectDir: string, projectId: string): Promise<ProjectLink | null> {
  let value: unknown;
  try {
    value = JSON.parse(await Deno.readTextFile(projectLinkPath(projectDir)));
  } catch (error) {
    if (isNotFoundError(error) || error instanceof SyntaxError) return null;
    throw error;
  }
  return isProjectLink(value) && value.projectId === projectId ? value : null;
}

/**
 * Write `.veryfront/project.json`.
 *
 * A rewrite for the same project keeps an existing `requiresPush` mark, so no
 * caller that refreshes the slug or control plane can drop the guard that
 * stops `up` from publishing over a project linked with `veryfront link`. It
 * also keeps the recorded `accountId` when the caller does not name one.
 */
export async function writeProjectLink(
  projectDir: string,
  link: Omit<ProjectLink, "version">,
): Promise<ProjectLink> {
  const directory = join(projectDir, PROJECT_LINK_DIRECTORY);
  const controlPlane = normalizeControlPlane(link.controlPlane);

  const before = await inspectProjectLinkPath(projectDir);
  if (!before.directoryExists) await Deno.mkdir(directory, { recursive: true });
  await inspectProjectLinkPath(projectDir);

  const existing = before.linkExists ? await existingLinkFor(projectDir, link.projectId) : null;
  const { accountId: namedAccountId, ...fields } = link;
  const accountId = namedAccountId ?? existing?.accountId;
  const value: ProjectLink = {
    version: PROJECT_LINK_VERSION,
    ...fields,
    ...(existing?.requiresPush ? { requiresPush: true as const } : {}),
    ...(accountId ? { accountId } : {}),
    controlPlane,
  };

  const path = projectLinkPath(projectDir);
  const temporaryPath = join(
    directory,
    `.${PROJECT_LINK_FILENAME}.${crypto.randomUUID()}.tmp`,
  );
  try {
    await Deno.writeTextFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`);
    await Deno.rename(temporaryPath, path);
  } catch (error) {
    try {
      await Deno.remove(temporaryPath);
    } catch (removeError) {
      if (!isNotFoundError(removeError)) throw removeError;
    }
    throw error;
  }

  return value;
}

export async function clearProjectLink(projectDir: string): Promise<void> {
  const inspected = await inspectProjectLinkPath(projectDir);
  if (inspected.linkExists) await Deno.remove(projectLinkPath(projectDir));
}

/** Track project identity and API origin so collaborators can reuse the association after clone. */
export async function saveSharedProjectAssociation(
  projectDir: string,
  projectSlug: string,
  apiUrl?: string,
  options?: { createNew: boolean },
): Promise<void> {
  const path = join(projectDir, "veryfront.json");
  let existing: Record<string, unknown> = {};
  let existingMode: number | undefined;
  try {
    const info = await Deno.lstat(path);
    existingMode = info.mode === null ? undefined : info.mode & 0o777;
    if (info.isSymlink || !info.isFile) {
      throw new Error("veryfront.json must be a regular file to save the project association.");
    }
    existing = JSON.parse(await Deno.readTextFile(path));
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      throw new Error("veryfront.json must contain a JSON object.");
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (options?.createNew) {
    await Deno.writeTextFile(
      path,
      `${JSON.stringify({ projectSlug, ...(apiUrl ? { apiUrl } : {}) }, null, 2)}\n`,
      { createNew: true },
    );
    return;
  }
  if (!isJsonMode() && typeof existing.apiToken === "string" && existing.apiToken.length > 0) {
    console.warn(
      "veryfront.json contains a legacy apiToken. Run veryfront login, then remove apiToken before committing this shared project association.",
    );
  }
  if (
    existing.projectSlug === projectSlug && (apiUrl === undefined || existing.apiUrl === apiUrl)
  ) {
    return;
  }
  await replaceSharedAssociation(
    projectDir,
    { ...existing, projectSlug, ...(apiUrl ? { apiUrl } : {}) },
    existingMode,
  );
}

/**
 * The project veryfront.json names, or null when there is no veryfront.json or
 * it names none. A veryfront.json that cannot be read as a JSON object is an
 * error, because it may still name a project.
 */
export async function readSharedProjectSlug(projectDir: string): Promise<string | null> {
  const path = join(projectDir, "veryfront.json");
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
  if (info.isSymlink || !info.isFile) {
    throw new Error("veryfront.json must be a regular file to read the project association.");
  }
  const existing: unknown = JSON.parse(await Deno.readTextFile(path));
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
    throw new Error("veryfront.json must contain a JSON object.");
  }
  const { projectSlug } = existing as Record<string, unknown>;
  return typeof projectSlug === "string" && projectSlug.trim() ? projectSlug : null;
}

/**
 * Move veryfront.json's `projectSlug` from `fromSlugs` (one slug, or every
 * slug the link has recorded, see {@link projectLinkSlugs}) to `toSlug`, or remove it
 * when `toSlug` is null, keeping every other key. A moved slug takes `apiUrl`
 * with it when the file records one, as `up` and `push` write both together.
 *
 * `up` and `push` write that slug together with the local link, and it takes
 * precedence over the link, so a link that is replaced or removed has to take
 * the slug with it. A slug that names another project was not written with the
 * link, so it stays.
 *
 * Returns a function that puts the original file back, for a caller whose
 * matching link change fails afterwards.
 */
export async function retargetSharedProjectAssociation(
  projectDir: string,
  fromSlugs: string | readonly string[],
  toSlug: string | null,
  apiUrl?: string,
): Promise<() => Promise<void>> {
  const unchanged = () => Promise.resolve();
  const path = join(projectDir, "veryfront.json");
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return unchanged;
    throw error;
  }
  if (info.isSymlink || !info.isFile) {
    throw new Error("veryfront.json must be a regular file to update the project association.");
  }
  const originalText = await Deno.readTextFile(path);
  const existing: unknown = JSON.parse(originalText);
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
    throw new Error("veryfront.json must contain a JSON object.");
  }
  const record = existing as Record<string, unknown>;
  const { projectSlug, ...rest } = record;
  const matches = typeof fromSlugs === "string" ? [fromSlugs] : fromSlugs;
  if (typeof projectSlug !== "string" || !matches.includes(projectSlug)) return unchanged;
  const next = toSlug === null ? rest : {
    ...record,
    projectSlug: toSlug,
    ...(typeof record.apiUrl === "string" && apiUrl ? { apiUrl } : {}),
  };
  if (JSON.stringify(next) === JSON.stringify(record)) return unchanged;
  const mode = info.mode === null ? undefined : info.mode & 0o777;
  await writeSharedAssociation(projectDir, `${JSON.stringify(next, null, 2)}\n`, mode);
  return () => writeSharedAssociation(projectDir, originalText, mode);
}

function replaceSharedAssociation(
  projectDir: string,
  value: Record<string, unknown>,
  existingMode: number | undefined,
): Promise<void> {
  return writeSharedAssociation(projectDir, `${JSON.stringify(value, null, 2)}\n`, existingMode);
}

async function writeSharedAssociation(
  projectDir: string,
  text: string,
  existingMode: number | undefined,
): Promise<void> {
  const path = join(projectDir, "veryfront.json");
  const temporary = join(projectDir, `.veryfront-association-${crypto.randomUUID()}.tmp`);
  try {
    await Deno.writeTextFile(
      temporary,
      text,
      { createNew: true, mode: existingMode ?? 0o600 },
    );
    if (existingMode !== undefined) await Deno.chmod(temporary, existingMode);
    await Deno.rename(temporary, path);
  } catch (error) {
    try {
      await Deno.remove(temporary);
    } catch (cleanupError) {
      if (!isNotFoundError(cleanupError)) {
        throw new AggregateError(
          [error, cleanupError],
          "Could not save the project association or remove its temporary file.",
          { cause: error },
        );
      }
    }
    throw error;
  }
}
