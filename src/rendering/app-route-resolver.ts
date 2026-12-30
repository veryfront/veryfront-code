/**
 * App Router Entity Resolution
 *
 * Resolves exact and parameterized App Router pages through the same captured,
 * bounded filesystem authority used by Pages Router entity discovery.
 */

import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { isCanonicalNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import type { EntityInfo, Frontmatter } from "#veryfront/types";
import {
  type EntityResolutionDirectoryEntry,
  type EntityResolutionOptions,
  type EntityResolutionSession,
  isRouteTraversalLimit,
  withEntityResolutionAdmission,
} from "#veryfront/types/entities/getEntityInfo.ts";
import {
  containsPathControlCharacters,
  getAppPageStems,
  isOrganizingDirectory,
  isPageFileOf,
  isRouteGroup,
  parseRouteParameterSegment,
  type RouteParameterKind,
} from "#veryfront/utils/route-path-utils.ts";
import { MAX_PATH_LENGTH_CHARS, MAX_ROUTE_SEGMENTS } from "#veryfront/utils/constants/limits.ts";
import { ROUTE_CONFLICT } from "#veryfront/errors/error-registry/route.ts";
import { isAbsolute, join, relative } from "#veryfront/compat/path";

interface RouteDirectory {
  readonly path: string;
  readonly entries: readonly EntityResolutionDirectoryEntry[];
}

const APP_PAGE_EXTENSION_PRIORITY = [
  ".mdx",
  ".md",
  ".tsx",
  ".jsx",
  ".ts",
  ".js",
] as const;

/** What a lookup makes of one candidate page file; `null` moves on to the next. */
type PageFileLoader<T> = (
  filePath: string,
  slug: string,
  appRoot: string,
  virtualRoot: string,
  session: EntityResolutionSession,
) => Promise<T | null>;

export function getAppRouteEntity(
  projectDir: string,
  slug: string,
  adapter: RuntimeAdapter,
  appDirName = "app",
  options: EntityResolutionOptions = {},
): Promise<EntityInfo | null> {
  return findAppRoutePage(projectDir, slug, adapter, appDirName, options, loadAppPage);
}

/**
 * Whether an App Router page answers this slug. Walks the same candidates as
 * `getAppRouteEntity`, but downloads no source where file metadata is enough.
 */
export async function appRouteExists(
  projectDir: string,
  slug: string,
  adapter: RuntimeAdapter,
  appDirName = "app",
  options: EntityResolutionOptions = {},
): Promise<boolean> {
  return await findAppRoutePage(projectDir, slug, adapter, appDirName, options, checkAppPage) ===
    true;
}

/** @internal Resolve the same public address for SSR, metadata and RSC. */
export async function findAppRoutePage<T>(
  projectDir: string,
  slug: string,
  adapter: RuntimeAdapter,
  appDirName: string,
  options: EntityResolutionOptions,
  loadPage: PageFileLoader<T>,
  resolveExact?: () => Promise<T | null>,
): Promise<T | null> {
  const normalizedSlug = normalizeRouteSlug(slug);
  const normalizedAppDir = normalizeProjectDirectory(appDirName);
  if (
    !isBoundedPath(projectDir) ||
    normalizedSlug === null ||
    normalizedAppDir === null
  ) return null;

  const appRoot = join(projectDir, normalizedAppDir);
  if (!isBoundedPath(appRoot)) return null;

  return await withEntityResolutionAdmission(
    projectDir,
    adapter,
    options,
    async (session) => {
      // Exact probes still work when a listing lags a newly created file.
      // Check the grouped siblings too before accepting an exact hit.
      let exactMatch: T | null = null;
      if (!normalizedSlug.split("/").some(isOrganizingDirectory)) {
        exactMatch = resolveExact
          ? await session.awaitOperation(resolveExact)
          : await tryExactMatch(
            projectDir,
            appRoot,
            normalizedSlug,
            normalizedAppDir,
            session,
            loadPage,
          );
      }
      try {
        return await matchDirectories(
          exactMatch,
          appRoot,
          normalizedSlug,
          normalizedAppDir,
          session,
          loadPage,
        );
      } catch (error) {
        // Group conflict discovery must not make an already verified exact page
        // unusable in large projects. Keep the existing traversal bounds.
        if (exactMatch !== null && isRouteTraversalLimit(error)) return exactMatch;
        throw error;
      }
    },
  );
}

async function tryExactMatch<T>(
  projectDir: string,
  appRoot: string,
  slug: string,
  virtualRoot: string,
  session: EntityResolutionSession,
  loadPage: PageFileLoader<T>,
): Promise<T | null> {
  const stems = getAppPageStems(slug).map((stem) => join(appRoot, stem));

  if (session.hasResolveFile) {
    for (const basePath of stems) {
      const resolvedPath = await session.resolveFile(basePath);
      if (resolvedPath === null) continue;
      if (!isPageFileOf(resolvedPath, basePath, projectDir)) continue;

      const entity = await loadPage(
        resolvedPath,
        slug,
        appRoot,
        virtualRoot,
        session,
      );
      if (entity) return entity;
    }
    return null;
  }

  const candidates = stems.flatMap((stem) =>
    APP_PAGE_EXTENSION_PRIORITY.map((extension) => `${stem}${extension}`)
  );
  for (const candidate of candidates) {
    const entity = await loadPage(candidate, slug, appRoot, virtualRoot, session);
    if (entity) return entity;
  }

  return null;
}

// A group and its parent share one URL position. Keep all physical directories
// until a page matches: two groups can share a prefix and own different children.
async function expandGroups(
  paths: string[],
  session: EntityResolutionSession,
): Promise<RouteDirectory[]> {
  const directories: RouteDirectory[] = [];
  const pending = new Set(paths);
  for (const path of pending) {
    if (!isBoundedPath(path)) continue;
    const entries = await readDirectoryOrNull(path, session);
    if (!entries) continue;
    directories.push({ path, entries });
    for (const entry of entries) {
      if (entry.isDirectory && isRouteGroup(entry.name)) pending.add(join(path, entry.name));
    }
  }
  return directories;
}

async function matchDirectories<T>(
  exact: T | null,
  appRoot: string,
  slug: string,
  virtualRoot: string,
  session: EntityResolutionSession,
  loadPage: PageFileLoader<T>,
): Promise<T | null> {
  const segments = slug === "" ? [] : slug.split("/");
  const directPath = join(appRoot, slug);

  async function visit(paths: string[], index: number, catchAll = false): Promise<T | null> {
    const directories = await expandGroups(paths, session);
    const segment = segments[index];
    if (segment === undefined) {
      const page = await loadMatchingPage(
        directories,
        exact,
        directPath,
        (directory) =>
          loadPageFromDirectory(directory, slug, appRoot, virtualRoot, session, loadPage),
      );
      if (page !== null || catchAll) return page;
    }

    for (const next of matchingDirectories(directories, segment, exact !== null)) {
      const rest = next.kind === "catch-all" || next.kind === "optional-catch-all";
      const page = await visit(next.paths, rest ? segments.length : index + 1, rest);
      if (page !== null) return page;
      // A matching ordinary directory retains its existing precedence. A group
      // elsewhere in the tree does not change how that directory is resolved.
      if (next.paths.some((path) => !relative(appRoot, path).split(/[\\/]/).some(isRouteGroup))) {
        break;
      }
    }
    return null;
  }

  return (await visit([appRoot], 0)) ?? exact;
}

async function loadMatchingPage<T>(
  directories: RouteDirectory[],
  exact: T | null,
  directPath: string,
  loadPage: (directory: RouteDirectory) => Promise<T | null>,
): Promise<T | null> {
  let match = exact;
  for (const directory of directories) {
    if (exact !== null && directory.path === directPath) continue;
    const page = await loadPage(directory);
    if (page === null) continue;
    if (match !== null) {
      throw ROUTE_CONFLICT.create({
        detail: "Multiple App Router pages match the same address",
      });
    }
    match = page;
  }
  return match;
}

type DirectoryKind = RouteParameterKind | "literal";

function* matchingDirectories(
  directories: RouteDirectory[],
  segment: string | undefined,
  literalOnly: boolean,
): Generator<{ kind: DirectoryKind; paths: string[] }> {
  // An actual group name cannot become an alias via a parameter fallback.
  if (
    segment && isOrganizingDirectory(segment) &&
    directories.some(({ entries }) =>
      entries.some((entry) => entry.isDirectory && entry.name === segment)
    )
  ) return;

  let kinds: DirectoryKind[] = ["literal", "dynamic", "catch-all", "optional-catch-all"];
  if (literalOnly) kinds = ["literal"];
  else if (segment === undefined) kinds = ["optional-catch-all"];
  for (const kind of kinds) {
    const paths = directories.flatMap((directory) => matchingPaths(directory, kind, segment));
    if (paths.length) yield { paths, kind };
  }
}

function matchingPaths(
  { path, entries }: RouteDirectory,
  kind: DirectoryKind,
  segment: string | undefined,
): string[] {
  const candidates = entries.filter((entry) => {
    if (!entry.isDirectory || isOrganizingDirectory(entry.name)) return false;
    if (kind === "literal") return entry.name === segment;
    const parameter = parseRouteParameterSegment(entry.name);
    return parameter?.kind === kind && parameter.suffix === "";
  });
  if (candidates.length > 1) {
    throw ROUTE_CONFLICT.create({
      detail: segment === undefined
        ? "Multiple optional catch-all App Router directories match the same route"
        : `Multiple ${kind} App Router directories match the same route segment`,
      context: { candidateCount: candidates.length },
    });
  }
  return candidates.map((candidate) => join(path, candidate.name));
}

async function readDirectoryOrNull(
  directory: string,
  session: EntityResolutionSession,
): Promise<Awaited<ReturnType<EntityResolutionSession["readDirectory"]>> | null> {
  try {
    return await session.readDirectory(directory);
  } catch (error) {
    if (isCanonicalNotFoundError(error)) return null;
    throw error;
  }
}

async function loadPageFromDirectory<T>(
  { path, entries }: RouteDirectory,
  slug: string,
  appRoot: string,
  virtualRoot: string,
  session: EntityResolutionSession,
  loadPage: PageFileLoader<T>,
): Promise<T | null> {
  // Choose from the directory listing instead of probing each extension: an
  // adapter may answer a read for a missing extension with a sibling file,
  // which would label that file's source with the wrong extension.
  const fileNames = new Set(
    entries.filter((entry) => !entry.isDirectory).map((entry) => entry.name),
  );

  for (const extension of APP_PAGE_EXTENSION_PRIORITY) {
    const fileName = `page${extension}`;
    if (!fileNames.has(fileName)) continue;
    const entity = await loadPage(
      join(path, fileName),
      slug,
      appRoot,
      virtualRoot,
      session,
    );
    if (entity) return entity;
  }
  return null;
}

async function checkAppPage(
  filePath: string,
  slug: string,
  appRoot: string,
  virtualRoot: string,
  session: EntityResolutionSession,
): Promise<true | null> {
  if (await session.fileExistsWithinRoot?.(filePath, appRoot, virtualRoot)) return true;
  // A listing can lag a page that was just created, so metadata confirms a page
  // but never rules one out: an exact read decides that.
  const page = await loadAppPage(filePath, slug, appRoot, virtualRoot, session);
  return page === null ? null : true;
}

async function loadAppPage(
  filePath: string,
  slug: string,
  appRoot: string,
  virtualRoot: string,
  session: EntityResolutionSession,
): Promise<EntityInfo | null> {
  const info = await session.readEntityWithinRoot(
    filePath,
    appRoot,
    virtualRoot,
  );
  if (!info) return null;

  const frontmatter: Frontmatter = { ...info.entity.frontmatter };
  if (typeof frontmatter.layout === "boolean") {
    frontmatter.layout = frontmatter.layout ? "default" : "false";
  }

  return {
    ...info,
    resolvedRouter: "app",
    entity: {
      ...info.entity,
      slug,
      type: "page",
      isPage: true,
      isLayout: false,
      isComponent: false,
      frontmatter,
    },
  };
}

function normalizeRouteSlug(value: string): string | null {
  if (!isBoundedPath(value) || value.includes("\\")) return null;
  const segments = value.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (
    segments.length > MAX_ROUTE_SEGMENTS ||
    segments.some((segment) => segment === "..")
  ) return null;
  return segments.join("/");
}

function normalizeProjectDirectory(value: string): string | null {
  if (!isBoundedPath(value) || value.includes("\\") || isAbsolute(value)) return null;
  const segments = value.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.some((segment) => segment === "..")) return null;
  return segments.length === 0 ? "." : segments.join("/");
}

function isBoundedPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_PATH_LENGTH_CHARS &&
    !containsPathControlCharacters(value);
}
