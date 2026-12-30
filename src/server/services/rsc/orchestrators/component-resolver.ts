import { createFileSystem, realPath } from "#veryfront/platform/compat/fs.ts";
import * as pathHelper from "#veryfront/compat/path";
import { findAppRoutePage } from "#veryfront/rendering/app-route-resolver.ts";
import { extractRouteParams, getAppPageStems } from "#veryfront/utils/route-path-utils.ts";
import type { FileSystemAdapter, RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { isWithinDirectory } from "#veryfront/security/path-validation.ts";

const fs = createFileSystem();

const PAGE_EXTENSIONS = ["mdx", "md", "tsx", "ts", "jsx", "js"] as const;

export async function resolveRenderComponent(
  pathname: string,
  projectDir: string,
  adapter: RuntimeAdapter,
  appDir: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const cleanPath = cleanPathname(pathname);
  const resolve = (slug: string) =>
    findAppRoutePage(
      projectDir,
      slug,
      adapter,
      appDir,
      { signal },
      (path, _slug, _root, _virtualRoot, session) =>
        session.awaitOperation(() => existingComponent(projectDir, path, adapter.fs)),
      () =>
        findFirstExistingPath(
          projectDir,
          appDir,
          slug === "" ? ["page", "index"] : getAppPageStems(slug),
          adapter.fs,
        ),
    );
  // Look through groups before treating /index and the home page as aliases.
  const page = await resolve(cleanPath);
  if (page !== null) return page;
  if (cleanPath === "index") return resolve("");
  if (cleanPath === "") {
    return findFirstExistingPath(projectDir, appDir, ["index/page"], adapter.fs);
  }
  return null;
}

export async function resolveComponentPath(
  pathname: string,
  projectDir: string,
  fsAdapter?: FileSystemAdapter,
  appDir: string = "app",
): Promise<string | null> {
  return findFirstExistingPath(projectDir, appDir, pageStems(cleanPathname(pathname)), fsAdapter);
}

function cleanPathname(pathname: string): string {
  return pathname.replace(/^\//, "").replace(/^_veryfront\/rsc\/render\//, "");
}

function pageStems(path: string): string[] {
  if (path === "") return ["page", "index"];
  // A page of its own comes before the home page.
  return path === "index" ? ["index/page", "page", "index"] : getAppPageStems(path);
}

async function findFirstExistingPath(
  projectDir: string,
  appDir: string,
  stems: string[],
  fsAdapter?: FileSystemAdapter,
): Promise<string | null> {
  const normalizedAppDir = appDir.replace(/^\/+/, "").replace(/(?<!\/)\/+$/, "") || "app";
  const patterns = stems.flatMap((stem) =>
    PAGE_EXTENSIONS.map((extension) => `${normalizedAppDir}/${stem}.${extension}`)
  );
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
  projectDir?: string,
): Record<string, string | string[]> {
  if (!componentPath) return {};
  return extractRouteParams(
    componentPath,
    cleanPathname(pathname),
    { app, router: "app" },
    projectDir,
  ).params;
}
