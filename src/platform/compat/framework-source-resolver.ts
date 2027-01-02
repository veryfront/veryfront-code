import { dirname, join, relative, resolve } from "#veryfront/compat/path/index.ts";
import type { FileInfo } from "#veryfront/platform/adapters/base.ts";
import { isWithinDirectory } from "#veryfront/utils/path-utils.ts";
import { isCompiledBinary } from "#veryfront/utils/platform.ts";
import { createFileSystem, isNotFoundError } from "./fs.ts";
import { PUBLISHED_RUNTIME_HELPERS } from "./published-runtime-helpers.ts";
import { getFrameworkRoot, getFrameworkRootFromMeta } from "./vfs-paths.ts";
import denoConfig from "#deno-config" with { type: "json" };

/**
 * Reject candidate paths that contain traversal indicators — plain `..`,
 * NUL, or any percent-encoded variant (including multiply-encoded forms such
 * as `%252e` or `%25252e`). The public `/_vf_modules/...` route reaches this
 * resolver, so a malicious basePath like
 * `_veryfront/%2e%2e%2fsecret.ts` would otherwise be joined with the
 * framework lookupDir and escape it.
 */
function hasDangerousSegments(candidate: string): boolean {
  if (candidate.includes("\0")) return true;
  // Plain-text traversal (post URL-decode).
  if (/(^|[/\\])\.\.([/\\]|$)/.test(candidate)) return true;
  // Any occurrence of a percent sign is treated as suspicious: this resolver
  // is called with inputs taken from URL path segments which have already
  // been decoded once upstream. A lingering `%` means the attacker
  // double-encoded the input, or that decoding missed a sequence — either
  // way, refuse to probe the filesystem. Framework source paths never
  // legitimately contain `%`.
  if (candidate.includes("%")) return true;
  return false;
}

/** Return whether an untrusted framework-relative source key is safe to probe. */
export function isSafeFrameworkSourceKey(candidate: string): boolean {
  return !hasDangerousSegments(candidate);
}

const FRAMEWORK_SOURCE_KEY_EXT_RE = /\.(?:src|tsx|ts|jsx|js|mjs|cjs|mdx|md|json)$/;

function normalizeFrameworkSourceKey(candidate: string): string {
  let normalized = candidate.replace(/\?.*$/s, "").replace(/^\.\/src\//, "").replace(
    /(?<!\/)\/+$/,
    "",
  );
  while (FRAMEWORK_SOURCE_KEY_EXT_RE.test(normalized)) {
    normalized = normalized.replace(FRAMEWORK_SOURCE_KEY_EXT_RE, "");
  }
  return normalized;
}

const publicConfig = denoConfig as {
  exports?: Record<string, string>;
  imports?: Record<string, string>;
};
const publicExportSpecifiers = new Set(
  Object.keys(publicConfig.exports ?? {}).map((specifier) =>
    specifier === "." ? "veryfront" : `veryfront/${specifier.replace(/^\.\//, "")}`
  ),
);
const supportedFrameworkOverrideTargetSpecifiers = [
  "veryfront/index.client",
  "veryfront/workflow/react",
  // Removed from the package exports. Pages of hosted projects may still import them.
  "veryfront/workflow/registry",
  "veryfront/workflow/claude-code/types",
  "veryfront/errors/general",
  "veryfront/errors/module",
  "veryfront/extensions/types",
] as const;
const PUBLIC_FRAMEWORK_SOURCE_KEYS = new Set(
  [
    ...Object.values(publicConfig.exports ?? {}),
    ...Object.entries(publicConfig.imports ?? {})
      .filter(([specifier]) => publicExportSpecifiers.has(specifier))
      .map(([, target]) => target),
    ...supportedFrameworkOverrideTargetSpecifiers
      .flatMap((targetSpecifier) => {
        const target = publicConfig.imports?.[targetSpecifier];
        return target === undefined ? [] : [target];
      }),
  ]
    .filter((target) => target.startsWith("./src/"))
    .map(normalizeFrameworkSourceKey),
);

/** Return whether a framework source key is the target of a public export. */
export function isPublicFrameworkSourceKey(candidate: string): boolean {
  return PUBLIC_FRAMEWORK_SOURCE_KEYS.has(normalizeFrameworkSourceKey(candidate));
}

export const FRAMEWORK_ROOT = getFrameworkRootFromMeta(import.meta.url);
export const FRAMEWORK_SRC_DIR = join(FRAMEWORK_ROOT, "src");
export const FRAMEWORK_EMBEDDED_SRC_DIR = join(FRAMEWORK_ROOT, "dist", "framework-src");

export const DEFAULT_FRAMEWORK_SOURCE_EXTENSIONS = [
  ".tsx.src",
  ".ts.src",
  ".jsx.src",
  ".js.src",
  ".mdx.src",
  ".md.src",
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".mdx",
  ".md",
] as const;

export interface FrameworkSourceFileSystem {
  stat(path: string): Promise<FileInfo>;
}

export interface FrameworkSourceLookupResult {
  path: string;
  lookupDir: string;
}

export interface ResolveFrameworkSourcePathOptions {
  fileSystem?: FrameworkSourceFileSystem;
  extraLookupDirs?: string[];
  extensions?: readonly string[];
  includeIndexFallback?: boolean;
  /** Override runtime detection, primarily for deterministic tests. */
  compiled?: boolean;
}

export interface ResolveRelativeFrameworkSourceImportOptions {
  fileSystem?: FrameworkSourceFileSystem;
  exists?: (path: string) => Promise<boolean>;
  extensions?: readonly string[];
  /** Override runtime detection, primarily for deterministic tests. */
  compiled?: boolean;
}

/**
 * The `src/` path that an embedded source was copied from. Other paths are
 * returned unchanged. Relative imports that leave the source tree, such as
 * those of the published runtime helpers, are written against this path.
 */
export function getOriginalFrameworkSourcePath(path: string): string {
  const root = getFrameworkRoot(path);
  if (!root) return path;
  const embeddedDir = join(root, "dist", "framework-src");
  if (!isWithinDirectory(embeddedDir, path)) return path;
  return join(root, "src", relative(embeddedDir, path).replace(/\.src$/, ""));
}

/**
 * Whether embedded sources win over the files under `src/`.
 *
 * Compiled binaries and the npm package ship pristine sources in
 * `dist/framework-src`. Their `src/` files can be rewritten or point into a
 * bundle, so they are not valid transform input. Source checkouts keep `src/`
 * first, so stale generated assets cannot shadow local edits.
 */
export function prefersEmbeddedFrameworkSources(moduleUrl: string = import.meta.url): boolean {
  return isCompiledBinary() || /\.js(?:\.src)?$/.test(new URL(moduleUrl).pathname);
}

export function getFrameworkSourceLookupDirs(
  extraLookupDirs: string[] = [],
  compiled = prefersEmbeddedFrameworkSources(),
): string[] {
  const seen = new Set<string>();
  const runtimeDirs = compiled
    ? [FRAMEWORK_EMBEDDED_SRC_DIR, FRAMEWORK_SRC_DIR]
    : [FRAMEWORK_SRC_DIR, FRAMEWORK_EMBEDDED_SRC_DIR];
  const ordered = [...runtimeDirs, ...extraLookupDirs];

  return ordered.filter((dir) => {
    if (seen.has(dir)) return false;
    seen.add(dir);
    return true;
  });
}

export function isFrameworkSourcePath(path: string): boolean {
  return path.startsWith(`${FRAMEWORK_SRC_DIR}/`) ||
    path.startsWith(`${FRAMEWORK_EMBEDDED_SRC_DIR}/`);
}

function expandFrameworkCandidatePaths(
  candidatePath: string,
  compiled = prefersEmbeddedFrameworkSources(),
): string[] {
  const candidateRoot = getFrameworkRoot(candidatePath);
  const candidateSrcDir = candidateRoot ? join(candidateRoot, "src") : FRAMEWORK_SRC_DIR;
  const candidateEmbeddedDir = candidateRoot
    ? join(candidateRoot, "dist", "framework-src")
    : FRAMEWORK_EMBEDDED_SRC_DIR;

  if (candidatePath.startsWith(`${candidateSrcDir}/`)) {
    const relativePath = candidatePath.slice(candidateSrcDir.length + 1);
    const embeddedPath = join(candidateEmbeddedDir, relativePath);
    const embeddedCandidates = embeddedPath.endsWith(".src")
      ? [embeddedPath]
      : [`${embeddedPath}.src`, embeddedPath];
    return compiled
      ? [...new Set([...embeddedCandidates, candidatePath])]
      : [...new Set([candidatePath, ...embeddedCandidates])];
  }

  if (candidatePath.startsWith(`${candidateEmbeddedDir}/`)) {
    const relativePath = candidatePath.slice(candidateEmbeddedDir.length + 1);
    const sourcePath = join(candidateSrcDir, relativePath).replace(/\.src$/, "");
    const embeddedCandidates = candidatePath.endsWith(".src")
      ? [candidatePath]
      : [`${candidatePath}.src`, candidatePath];
    return compiled
      ? [...new Set([...embeddedCandidates, sourcePath])]
      : [...new Set([sourcePath, ...embeddedCandidates])];
  }

  return [candidatePath];
}

async function findExistingFrameworkCandidate(
  candidatePath: string,
  options: ResolveRelativeFrameworkSourceImportOptions = {},
): Promise<string | null> {
  const fs = options.fileSystem ?? createFileSystem();
  const exists = options.exists ?? (async (path: string) => {
    try {
      const stat = await fs.stat(path);
      return stat.isFile;
    } catch (error) {
      if (isNotFoundError(error)) return false;
      throw error;
    }
  });

  for (const candidate of expandFrameworkCandidatePaths(candidatePath, options.compiled)) {
    if (await exists(candidate)) return candidate;
  }

  return null;
}

export async function resolveFrameworkSourcePath(
  relativePathWithoutExt: string,
  options: ResolveFrameworkSourcePathOptions = {},
): Promise<FrameworkSourceLookupResult | null> {
  // VULN-FS-3: Reject any candidate containing traversal indicators
  // (plain or percent-encoded) before joining with the framework lookup dir.
  // The public /_vf_modules/... route reaches this function with user input.
  if (!isSafeFrameworkSourceKey(relativePathWithoutExt)) return null;

  const fs = options.fileSystem ?? createFileSystem();
  const lookupDirs = getFrameworkSourceLookupDirs(options.extraLookupDirs, options.compiled);
  const extensions = options.extensions ?? DEFAULT_FRAMEWORK_SOURCE_EXTENSIONS;
  const candidates = [relativePathWithoutExt];

  if (options.includeIndexFallback !== false) {
    candidates.push(`${relativePathWithoutExt}/index`);
  }

  for (const lookupDir of lookupDirs) {
    for (const candidate of candidates) {
      for (const ext of extensions) {
        const candidatePath = join(lookupDir, candidate + ext);

        // Defence in depth: even if the candidate passed the textual gate
        // above, confirm the joined path is physically within the lookup dir.
        if (!isWithinDirectory(lookupDir, candidatePath)) continue;

        try {
          const stat = await fs.stat(candidatePath);
          if (stat.isFile) {
            return {
              path: candidatePath,
              lookupDir,
            };
          }
        } catch (error) {
          if (!isNotFoundError(error)) throw error;
        }
      }
    }
  }

  return null;
}

export async function resolveRelativeFrameworkSourceImport(
  specifier: string,
  fromSourcePath: string,
  options: ResolveRelativeFrameworkSourceImportOptions = {},
): Promise<string | null> {
  if (
    (!specifier.startsWith("./") && !specifier.startsWith("../")) ||
    specifier.includes("\0") ||
    specifier.includes("\\")
  ) {
    return null;
  }

  const candidateRoot = getFrameworkRoot(fromSourcePath);
  if (!candidateRoot) return null;

  const candidateSourceDir = join(candidateRoot, "src");
  const candidateEmbeddedDir = join(candidateRoot, "dist", "framework-src");
  const containingTree = isWithinDirectory(candidateSourceDir, fromSourcePath)
    ? candidateSourceDir
    : isWithinDirectory(candidateEmbeddedDir, fromSourcePath)
    ? candidateEmbeddedDir
    : null;
  if (!containingTree) return null;

  const extensions = options.extensions ?? DEFAULT_FRAMEWORK_SOURCE_EXTENSIONS;
  const basePath = resolve(dirname(fromSourcePath), specifier);
  const originalBasePath = resolve(
    dirname(getOriginalFrameworkSourcePath(fromSourcePath)),
    specifier,
  );
  const isPublishedRuntimeHelper = PUBLISHED_RUNTIME_HELPERS.some(
    (helper) => originalBasePath === join(candidateRoot, helper),
  );
  if (!isWithinDirectory(containingTree, basePath) && !isPublishedRuntimeHelper) return null;
  if (isPublishedRuntimeHelper) {
    return await findExistingFrameworkCandidate(originalBasePath, options);
  }

  if (/\.(tsx?|jsx?|mjs)$/.test(specifier)) {
    const explicitCandidates = [basePath, `${basePath}.src`];

    if (basePath.endsWith(".js") || basePath.endsWith(".mjs")) {
      const stem = basePath.replace(/\.(?:m?js)$/, "");
      for (const ext of [".ts", ".tsx", ".jsx", ".js", ".mjs"]) {
        explicitCandidates.push(`${stem}${ext}.src`, `${stem}${ext}`);
      }
    }

    for (const candidate of explicitCandidates) {
      const resolved = await findExistingFrameworkCandidate(candidate, options);
      if (resolved) return resolved;
    }

    return null;
  }

  for (const ext of extensions) {
    const candidate = await findExistingFrameworkCandidate(basePath + ext, options);
    if (candidate) return candidate;
  }

  for (const ext of extensions) {
    const candidate = await findExistingFrameworkCandidate(join(basePath, "index" + ext), options);
    if (candidate) return candidate;
  }

  return null;
}
