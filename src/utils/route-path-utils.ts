/**************************
 * Route Path Utilities
 *
 * Consolidated utilities for route path handling, dynamic segment detection,
 * and route parameter extraction. Used across page rendering, routing, and build.
 **************************/

/** Supported page file extensions */
export const PAGE_EXTENSIONS = [".tsx", ".jsx", ".ts", ".js", ".mdx", ".md"] as const;

/** Supported component file extensions (subset of page extensions) */
export const COMPONENT_EXTENSIONS = [".tsx", ".jsx", ".ts", ".js"] as const;

/** Regex for matching and removing file extensions */
const EXTENSION_REGEX = /\.(tsx|jsx|ts|js|mdx|md)$/;
const ROUTE_PARAMETER_FILE_SUFFIX_REGEX = /^\.(tsx|jsx|ts|js|mdx|md)$/i;

/** Reject control characters before paths reach runtime filesystem adapters. */
export function containsPathControlCharacters(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return true;
  }
  return false;
}

/** App Router groups organize source files without consuming a URL segment. */
export function isRouteGroup(name: string): boolean {
  return name.startsWith("(") && name.endsWith(")") && !name.includes("/") &&
    !name.includes("\\") && !containsPathControlCharacters(name);
}

export type RouteParameterKind =
  | "dynamic"
  | "catch-all"
  | "optional-catch-all";

export interface ParsedRouteParameter {
  name: string;
  kind: RouteParameterKind;
  /** Literal suffix after the route parameter, such as `.tsx`. */
  suffix: string;
}

function isValidParameterName(name: string): boolean {
  return /^[\w-]+(?:\.[\w-]+)*$/.test(name);
}

/** Parse a complete dynamic route segment using the public route grammar. */
export function parseRouteParameterSegment(
  segment: string,
): ParsedRouteParameter | null {
  if (!segment.startsWith("[") || containsPathControlCharacters(segment)) {
    return null;
  }

  let marker: string;
  let kind: RouteParameterKind;
  let closing: string;
  if (segment.startsWith("[[...")) {
    marker = "[[...";
    kind = "optional-catch-all";
    closing = "]]";
  } else if (segment.startsWith("[...")) {
    marker = "[...";
    kind = "catch-all";
    closing = "]";
  } else {
    marker = "[";
    kind = "dynamic";
    closing = "]";
  }

  const closingIndex = segment.indexOf(closing, marker.length);
  if (closingIndex === -1) return null;

  const name = segment.slice(marker.length, closingIndex);
  const suffix = segment.slice(closingIndex + closing.length);
  if (!isValidParameterName(name)) return null;
  if (suffix !== "" && !ROUTE_PARAMETER_FILE_SUFFIX_REGEX.test(suffix)) {
    return null;
  }
  return { name, kind, suffix };
}

/**
 * Check if a segment name is a dynamic route segment.
 * Handles both directory names like "[id]" and file names like "[id].tsx"
 */
export function isDynamicSegment(name: string): boolean {
  return parseRouteParameterSegment(name) !== null;
}

/**
 * Check if a route pattern contains any dynamic segments
 */
export function isDynamicRoute(pattern: string): boolean {
  return pattern.split(/[\\/]/).some(isDynamicSegment);
}

/**
 * Check if a segment is a catch-all segment ([...slug] or [[...slug]])
 */
export function isCatchAllSegment(name: string): boolean {
  const parameter = parseRouteParameterSegment(name);
  return parameter?.kind === "catch-all" || parameter?.kind === "optional-catch-all";
}

/**
 * Remove file extension from a path
 */
export function removeFileExtension(path: string): string {
  return path.replace(EXTENSION_REGEX, "");
}

/**
 * Extract parameter name from a dynamic segment.
 * "[id]" -> "id"
 * "[...slug]" -> "slug"
 * "[[...params]]" -> "params"
 */
export function extractParamName(segment: string): string {
  return parseRouteParameterSegment(segment)?.name ?? segment;
}

/**
 * Router type detection result
 */
interface RouterBasePath {
  type: "app" | "pages" | null;
  relativePath: string | null;
}

export interface RouterDirectories {
  app?: string;
  pages?: string;
  /** The matched or explicitly configured router, for files in both folders. */
  router?: "app" | "pages";
}

/** Without a request match, the closest root wins. Equal roots prefer App Router. */
export function selectRouterBasePath(
  app: string | null,
  pages: string | null,
  router?: RouterDirectories["router"],
): RouterBasePath {
  if (app === null && pages === null) return { type: null, relativePath: null };
  if (app === null) return { type: "pages", relativePath: pages };
  if (pages === null) return { type: "app", relativePath: app };

  // Both paths end at the same file, so the shorter suffix has the closer root.
  const type = router ?? (app.length <= pages.length ? "app" : "pages");
  return { type, relativePath: type === "app" ? app : pages };
}

function normalizeRouterPath(path: string): string {
  return path.split(/[\\/]/).filter((part) => part && part !== ".").join("/");
}

/** The router folder that a file of the project is in, by its place in the project. */
function findRouterBasePath(
  pageEntityId: string,
  directories: RouterDirectories,
  projectDir: string,
): RouterBasePath | undefined {
  const path = pageEntityId.replaceAll("\\", "/");
  const project = `${projectDir.replaceAll("\\", "/").replace(/(?<!\/)\/+$/, "")}/`;
  // A relative folder other than "." can't be told apart from a folder in the project.
  if (!/^(?:[A-Za-z]:)?\//.test(project) && project !== "./") return undefined;
  // Only a complete path has the project folder in front.
  const projectPath = normalizeRouterPath(
    path.startsWith(project) ? path.slice(project.length) : path,
  );

  const findBelow = (type: "app" | "pages") => {
    const root = normalizeRouterPath(directories[type] ?? type);
    if (!root) return projectPath;
    return projectPath.startsWith(`${root}/`) ? projectPath.slice(root.length + 1) : null;
  };
  const match = selectRouterBasePath(findBelow("app"), findBelow("pages"), directories.router);
  return match.type ? match : undefined;
}

function extractPathBelowRoot(pageEntityId: string, root: string): string | null {
  const normalizedPath = `/${normalizeRouterPath(pageEntityId)}`;
  const normalizedRoot = normalizeRouterPath(root);
  if (!normalizedRoot) return normalizedPath.slice(1);

  const marker = `/${normalizedRoot}/`;
  const rootIndex = normalizedPath.lastIndexOf(marker);
  return rootIndex === -1 ? null : normalizedPath.substring(rootIndex + marker.length);
}

/**
 * Extract the router base path from a page entity ID.
 * Detects whether it's an App Router (/app/) or Pages Router (/pages/) path.
 */
export function extractRouterBasePath(
  pageEntityId: string,
  directories: RouterDirectories = {},
  projectDir?: string,
): RouterBasePath {
  const inProject = projectDir === undefined
    ? undefined
    : findRouterBasePath(pageEntityId, directories, projectDir);
  if (inProject) return inProject;

  // Without a known project boundary a folder named "pages" can itself be
  // an App Router URL segment. Preserve the legacy App-first lookup.
  return selectRouterBasePath(
    extractPathBelowRoot(pageEntityId, directories.app ?? "app"),
    extractPathBelowRoot(pageEntityId, directories.pages ?? "pages"),
    directories.router ?? "app",
  );
}

/**
 * Result of route parameter extraction
 */
interface ExtractedRouteParams {
  params: Record<string, string | string[]>;
  matched: boolean;
}

/**
 * Extract route parameters from a page entity ID and URL slug.
 * Handles both App Router and Pages Router patterns.
 *
 * @param pageEntityId - The page entity ID (file path)
 * @param slug - The URL slug to match against
 * @param directories - The configured router folders
 * @param projectDir - The folder of the project. Its own name is not part of the route.
 * @returns Extracted parameters and whether matching succeeded
 */
export function extractRouteParams(
  pageEntityId: string,
  slug: string,
  directories: RouterDirectories = {},
  projectDir?: string,
): ExtractedRouteParams {
  const params: Record<string, string | string[]> = Object.create(null);

  const { type, relativePath } = extractRouterBasePath(pageEntityId, directories, projectDir);
  if (!relativePath) return { params, matched: false };

  const pathSegments = relativePath
    .split("/")
    .filter((segment) => type !== "app" || !isRouteGroup(segment))
    .map(removeFileExtension)
    .filter((segment) => segment.length > 0);
  // Only the file of an App Router page is not part of the address, not a folder of that name.
  if (type === "app" && /^(?:page|route)$/.test(pathSegments.at(-1) ?? "")) pathSegments.pop();

  const slugSegments = slug.split("/").filter(Boolean);

  for (let i = 0; i < pathSegments.length && i < slugSegments.length; i++) {
    const pathSegment = pathSegments[i];
    if (!pathSegment || !isDynamicSegment(pathSegment)) continue;

    const paramName = extractParamName(pathSegment);

    if (isCatchAllSegment(pathSegment)) {
      params[paramName] = slugSegments.slice(i);
      break;
    }

    params[paramName] = slugSegments[i]!;
  }

  const nextPathSegment = pathSegments[slugSegments.length];
  const nextParameter = nextPathSegment ? parseRouteParameterSegment(nextPathSegment) : null;
  if (nextParameter?.kind === "optional-catch-all") {
    const staticPrefixMatches = pathSegments
      .slice(0, slugSegments.length)
      .every((segment, index) => isDynamicSegment(segment) || segment === slugSegments[index]);
    if (staticPrefixMatches) {
      params[nextParameter.name] = [];
    }
  }

  return { params, matched: Object.keys(params).length > 0 };
}

/**
 * Extract relative path from an absolute path by removing the project directory prefix.
 *
 * @param absolutePath - The absolute file path
 * @param projectDir - The project root directory
 * @returns The relative path within the project
 */
export function extractRelativePath(absolutePath: string, projectDir: string): string {
  const path = absolutePath.startsWith(projectDir)
    ? absolutePath.slice(projectDir.length)
    : absolutePath;

  return path.replace(/^\//, "");
}

/**
 * Extract route params using pattern matching (for slug-mapper).
 * This is a more flexible version that works with route patterns directly.
 *
 * @param pattern - The route pattern (e.g., "[id]/posts/[...slug]")
 * @param slug - The URL slug to match
 * @returns Extracted params or null if no match
 */
export function extractParamsFromPattern(
  pattern: string,
  slug: string,
): Record<string, string | string[]> | null {
  const patternParts = pattern.split("/").filter(Boolean);
  const slugParts = slug.split("/").filter(Boolean);

  const params: Record<string, string | string[]> = Object.create(null);

  const hasCatchAll = patternParts.some(isCatchAllSegment);
  if (!hasCatchAll && patternParts.length !== slugParts.length) return null;

  let slugIndex = 0;

  for (const patternPart of patternParts) {
    if (isCatchAllSegment(patternPart)) {
      params[extractParamName(patternPart)] = slugParts.slice(slugIndex);
      return params;
    }

    if (isDynamicSegment(patternPart)) {
      if (slugIndex >= slugParts.length) return null;
      params[extractParamName(patternPart)] = slugParts[slugIndex]!;
      slugIndex++;
      continue;
    }

    if (slugParts[slugIndex] !== patternPart) return null;
    slugIndex++;
  }

  if (slugIndex < slugParts.length) return null;

  return params;
}

/**
 * Check if a pattern matches a slug
 */
export function matchesPattern(pattern: string, slug: string): boolean {
  return extractParamsFromPattern(pattern, slug) !== null;
}

/**
 * Whether a file an adapter resolved is `stem` plus one page extension. An
 * adapter may answer with a sibling, whose page has another address. Paths may
 * be absolute or relative to `projectDir`.
 */
export function isPageFileOf(resolvedPath: string, stem: string, projectDir: string): boolean {
  const toProjectPath = (path: string) => {
    const normalized = path.replaceAll("\\", "/");
    const root = projectDir.replaceAll("\\", "/").replace(/\/$/, "");
    return (normalized.startsWith(`${root}/`) ? normalized.slice(root.length) : normalized)
      .replace(/^(?:\.?\/)+/, "");
  };
  const withoutExtension = toProjectPath(resolvedPath).replace(/\.(?:mdx?|tsx?|jsx?)$/, "");
  return withoutExtension !== toProjectPath(resolvedPath) &&
    withoutExtension === toProjectPath(stem);
}

/** Files with a role in their folder. Their names are not addresses. */
const APP_ROLE_FILE_NAMES = new Set([
  "page",
  "index",
  "layout",
  "template",
  "default",
  "loading",
  "error",
  "global-error",
  "not-found",
  "route",
]);

/** Route groups, intercepted routes and slots are not part of an address. */
export function isOrganizingDirectory(name: string): boolean {
  return name.startsWith("(") || name.startsWith("@");
}

/** Whether a file stem, from the app directory, can hold a page of `getAppPageStems`. */
export function isAppPageStem(stem: string): boolean {
  const segments = stem.split("/");
  const name = segments.at(-1)!;
  return !segments.some(isOrganizingDirectory) &&
    (name === "page" || name === "index" || !APP_ROLE_FILE_NAMES.has(name));
}

/** File stems, from the app directory, that hold the App Router page of an address. */
export function getAppPageStems(slug: string): string[] {
  if (slug === "") return ["page", "", "index"];
  const segments = slug.split("/");
  if (segments.some(isOrganizingDirectory)) return [];
  const flat = APP_ROLE_FILE_NAMES.has(segments.at(-1)!) ? [] : [slug];
  return [`${slug}/page`, ...flat, `${slug}/index`];
}
