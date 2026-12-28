import { createFileSystem, realPath } from "#veryfront/platform/compat/fs.ts";
import * as pathHelper from "#veryfront/compat/path";
import { findAppRoutePage } from "#veryfront/rendering/app-route-resolver.ts";
import { extractRouteParams, isRouteGroup } from "#veryfront/utils/route-path-utils.ts";
import type { FileSystemAdapter, RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { isWithinDirectory } from "#veryfront/security/path-validation.ts";

const fs = createFileSystem();

const PAGE_EXTENSIONS = ["mdx", "md", "tsx", "ts", "jsx", "js"] as const;

export function resolveRenderComponent(
  pathname: string,
  projectDir: string,
  adapter: RuntimeAdapter,
  appDir: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const cleanPath = cleanPathname(pathname);
  return findAppRoutePage(
    projectDir,
    cleanPath === "index" ? "" : cleanPath,
    adapter,
    appDir,
    { signal },
    (path, _slug, _root, _virtualRoot, session) =>
      session.awaitOperation(() => existingComponent(projectDir, path, adapter.fs)),
    () => resolveComponentPath(pathname, projectDir, adapter.fs, appDir),
  );
}

export async function resolveComponentPath(
  pathname: string,
  projectDir: string,
  fsAdapter?: FileSystemAdapter,
  appDir: string = "app",
): Promise<string | null> {
  const cleanPath = cleanPathname(pathname);
  if (cleanPath.split("/").some(isRouteGroup)) return null;
  const normalizedAppDir = appDir.replace(/^\/+|(?<!\/)\/+$/g, "") || "app";
  const rootPatterns = PAGE_EXTENSIONS.map((extension) => `${normalizedAppDir}/page.${extension}`);

  if (cleanPath === "index") {
    const rootMatch = await findFirstExistingPath(projectDir, rootPatterns, fsAdapter);
    if (rootMatch) return rootMatch;
  }

  const patterns = [
    ...PAGE_EXTENSIONS.map((extension) => `${normalizedAppDir}/${cleanPath}/page.${extension}`),
    ...PAGE_EXTENSIONS.map((extension) => `${normalizedAppDir}/${cleanPath}.${extension}`),
  ];
  return findFirstExistingPath(projectDir, patterns, fsAdapter);
}

function cleanPathname(pathname: string): string {
  const cleaned = pathname.replace(/^\//, "").replace(/^_veryfront\/rsc\/render\//, "");
  return cleaned || "index";
}

async function findFirstExistingPath(
  projectDir: string,
  patterns: string[],
  fsAdapter?: FileSystemAdapter,
): Promise<string | null> {
  for (const pattern of patterns) {
    const path = await existingComponent(
      projectDir,
      pathHelper.join(projectDir, pattern),
      fsAdapter,
    );
    if (path) return path;
  }
  return null;
}

async function existingComponent(
  projectDir: string,
  path: string,
  fsAdapter?: FileSystemAdapter,
): Promise<string | null> {
  if (!isWithinDirectory(pathHelper.resolve(projectDir), pathHelper.resolve(path))) return null;
  if (!await isCanonicalCandidateContained(projectDir, path, fsAdapter)) return null;
  return await fileExists(path, fsAdapter) ? path : null;
}

/**
 * Confirm a lexically contained candidate stays inside the project once
 * symlinks are resolved. An adapter must either declare
 * `symlinkSemantics: "none"` or provide canonical paths.
 */
async function isCanonicalCandidateContained(
  projectRoot: string,
  candidate: string,
  fsAdapter?: FileSystemAdapter,
): Promise<boolean> {
  const semantics = fsAdapter
    ? Object.getOwnPropertyDescriptor(fsAdapter, "symlinkSemantics")
    : undefined;
  if (semantics && "value" in semantics && semantics.value === "none") return true;

  const canonicalize = fsAdapter ? fsAdapter.realPath?.bind(fsAdapter) : realPath;
  if (!canonicalize) return false;
  try {
    const [canonicalRoot, canonicalCandidate] = await Promise.all([
      canonicalize(projectRoot),
      canonicalize(candidate),
    ]);
    return isWithinDirectory(canonicalRoot, canonicalCandidate);
  } catch {
    return false;
  }
}

async function fileExists(filePath: string, fsAdapter?: FileSystemAdapter): Promise<boolean> {
  try {
    const stat = fsAdapter ? await fsAdapter.stat(filePath) : await fs.stat(filePath);
    return stat.isFile;
  } catch (_) {
    /* expected: file may not exist */
    return false;
  }
}

export function extractParams(
  pathname: string,
  componentPath?: string,
  app = "app",
): Record<string, string | string[]> {
  if (!componentPath) return {};
  return extractRouteParams(componentPath, cleanPathname(pathname), { app }).params;
}
