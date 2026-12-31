import { extname, join } from "#veryfront/compat/path";
import { rendererLogger } from "#veryfront/utils";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import {
  FRAMEWORK_EMBEDDED_SRC_DIR,
  FRAMEWORK_ROOT,
  resolveFrameworkSourcePath,
} from "#veryfront/platform/compat/framework-source-resolver.ts";
import { DIRECTORY_PREFIXES, LOG_PREFIX_MDX_LOADER, MODULE_EXTENSIONS } from "../constants.ts";
import { getLocalFs } from "../cache/index.ts";
import { canonicalizeContainedModulePath } from "./module-path.ts";
import { listModuleSourceCandidates } from "#veryfront/modules/server/module-source-candidates.ts";
import { captureBoundedTextReader } from "#veryfront/platform/adapters/bounded-text-reader.ts";
import { MAX_MDX_MODULE_CODE_BYTES, ModuleSourceLimitError } from "../module-fetcher/limits.ts";
import { scopeToRequestAuthority } from "#veryfront/platform/adapters/fs/veryfront/request-authority.ts";
import { isNotFoundError } from "#veryfront/platform/compat/fs.ts";

const logger = rendererLogger.component("file-finder");

// Log framework paths on first load for debugging
logger.debug("Module loaded with framework paths", {
  FRAMEWORK_ROOT,
  EMBEDDED_SRC_DIR: FRAMEWORK_EMBEDDED_SRC_DIR,
});

export interface FileResolutionResult {
  sourceCode: string;
  actualFilePath: string;
}

function decodeContent(content: string | Uint8Array): string {
  return typeof content === "string" ? content : new TextDecoder().decode(content);
}

async function tryReadFile(
  path: string,
  readFile: (path: string) => Promise<string | Uint8Array>,
): Promise<FileResolutionResult | null> {
  try {
    const content = await readFile(path);
    return { sourceCode: decodeContent(content), actualFilePath: path };
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

function stripTrailingSlashes(path: string): string {
  return path.replace(/(?<!\/)\/+$/, "");
}

/** Framework modules are only resolved via the internal _veryfront/ prefix. */
const FRAMEWORK_PREFIX = "_veryfront/";

// Source snapshots make admitted bytes reusable across loads. Local files
// without snapshot metadata are read again so edits remain immediately visible.
const sourceFiles = new WeakMap<object, Map<string, FileResolutionResult>>();
const MAX_SOURCE_FILES_PER_FILESYSTEM = 16;

async function sourceKey(
  normalizedPath: string,
  adapter: RuntimeAdapter,
  projectDir?: string,
): Promise<string | undefined> {
  const path = canonicalizeContainedModulePath(normalizedPath);
  if (!path || path.replace(/^_vf_modules\//, "").startsWith(FRAMEWORK_PREFIX)) return undefined;
  if (!/\.(?:[cm]?[jt]sx?|mdx?)$/.test(path.replace(/\?.*$/s, "").replace(/\.js$/, ""))) {
    return undefined;
  }
  const fs = adapter.fs;
  if (!fs.getSourceSnapshotIdentity || !fs.getSourceSnapshotVersion) return undefined;
  try {
    await fs.ensureSourceSnapshotFresh?.("mdx-source-file");
    const identity = await fs.getSourceSnapshotIdentity();
    const version = await fs.getSourceSnapshotVersion();
    if (typeof identity !== "string" || typeof version !== "number") return undefined;
    if (
      await fs.getSourceSnapshotIdentity() !== identity ||
      await fs.getSourceSnapshotVersion() !== version
    ) return undefined;
    return scopeToRequestAuthority(JSON.stringify([projectDir, identity, version, path]));
  } catch {
    // Unavailable snapshot metadata disables reuse, not the source read.
    return undefined;
  }
}

async function readCachedSourceFile(
  normalizedPath: string,
  adapter: RuntimeAdapter,
  projectDir: string | undefined,
  read: () => Promise<FileResolutionResult | null>,
): Promise<FileResolutionResult | null> {
  const key = await sourceKey(normalizedPath, adapter, projectDir);
  const cache = sourceFiles.get(adapter.fs);
  const cached = key === undefined ? undefined : cache?.get(key);
  if (cached) return { ...cached };
  const result = await read();
  if (result && key !== undefined && await sourceKey(normalizedPath, adapter, projectDir) === key) {
    const entries = cache ?? new Map<string, FileResolutionResult>();
    if (entries.size >= MAX_SOURCE_FILES_PER_FILESYSTEM) {
      entries.delete(entries.keys().next().value!);
    }
    entries.set(key, { ...result });
    sourceFiles.set(adapter.fs, entries);
  }
  return result;
}

export async function resolveModuleFile(
  normalizedPath: string,
  adapter: RuntimeAdapter,
  projectDir?: string,
  readers?: {
    project(path: string): Promise<string | Uint8Array>;
    framework(path: string, root: string): Promise<string | Uint8Array>;
  },
): Promise<FileResolutionResult | null> {
  const normalized = canonicalizeContainedModulePath(normalizedPath);
  if (!normalized) {
    logger.warn(`${LOG_PREFIX_MDX_LOADER} Rejected module path outside project root`);
    return null;
  }
  const withoutVfModules = normalized.replace(/^_vf_modules\//, "");
  const isFramework = withoutVfModules.startsWith(FRAMEWORK_PREFIX);
  const rawPath = isFramework ? withoutVfModules.slice(FRAMEWORK_PREFIX.length) : withoutVfModules;
  const filePathWithoutJs = rawPath.replace(/\?.*$/s, "").replace(/\.js$/, "");

  // Once a project source has been selected, filesystem extension fallback
  // must not change its identity, including after an indexed lookup.
  const readExactProjectFile = readers?.project ??
    (async (path: string) => {
      try {
        return (await captureBoundedTextReader(adapter.fs).readUtf8(
          path,
          MAX_MDX_MODULE_CODE_BYTES,
          "Project module",
        )).content;
      } catch (error) {
        if (error instanceof TypeError && error.cause instanceof RangeError) {
          throw new ModuleSourceLimitError(
            normalizedPath,
            MAX_MDX_MODULE_CODE_BYTES + 1,
            MAX_MDX_MODULE_CODE_BYTES,
          );
        }
        throw error;
      }
    });

  const hasKnownExt = /\.(?:[cm]?[jt]sx?|mdx?)$/.test(filePathWithoutJs);
  if (!isFramework && hasKnownExt) {
    return await readCachedSourceFile(normalizedPath, adapter, projectDir, async () => {
      // The exact file always wins. Index resolvers and directory fallbacks can
      // substitute a sibling, so read that file directly first. An import with
      // another ending (`./X.jsx` for `X.tsx`) falls back like the server render.
      const useLocalPath = projectDir !== undefined && !adapter.fs.resolveFile;
      const path = useLocalPath
        ? join(stripTrailingSlashes(projectDir), filePathWithoutJs)
        : filePathWithoutJs;
      const readProjectFile = readers?.project ??
        (useLocalPath ? (path: string) => getLocalFs().readTextFile(path) : readExactProjectFile);
      const statFile = (path: string) =>
        useLocalPath ? getLocalFs().stat(path) : adapter.fs.stat(path);
      // A directory named like a candidate is a miss, as in the module server.
      // Ask the filesystem instead of reading the error code.
      const readCandidate = async (path: string) => {
        try {
          return await tryReadFile(path, readProjectFile);
        } catch (error) {
          const info = await statFile(path).catch(() => undefined);
          if (info?.isDirectory) return null;
          throw error;
        }
      };
      const exact = await readCandidate(path);
      if (exact) return exact;
      // The named file is missing. Probe the module server's candidates in its
      // order with the exact reader, so an index with another extension order
      // cannot pick a different file than the browser gets.
      const { groups } = listModuleSourceCandidates(
        filePathWithoutJs,
        rawPath.replace(/\?.*$/s, ""),
      );
      const fallbacks = new Set(groups.flat().filter((candidate) => !candidate.endsWith(".src")));
      for (const candidate of fallbacks) {
        const fallbackPath = useLocalPath
          ? join(stripTrailingSlashes(projectDir), candidate)
          : candidate;
        const result = await readCandidate(fallbackPath);
        if (result) return result;
      }
      return null;
    });
  }
  const filePathWithoutExt = hasKnownExt
    ? filePathWithoutJs.replace(/\.(tsx|ts|jsx|js|mdx)$/, "")
    : filePathWithoutJs;

  if (!isFramework && adapter.fs.resolveFile) {
    for (const prefix of DIRECTORY_PREFIXES) {
      const basePath = prefix + filePathWithoutExt;
      const resolvedPath = await adapter.fs.resolveFile(basePath);
      if (!resolvedPath) continue;

      try {
        const content = await readExactProjectFile(resolvedPath);
        logger.debug(`${LOG_PREFIX_MDX_LOADER} Found file via index`, {
          normalizedPath,
          basePath,
          resolvedPath,
        });
        return { sourceCode: decodeContent(content), actualFilePath: resolvedPath };
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
        logger.warn(`${LOG_PREFIX_MDX_LOADER} Failed to read resolved file`, {
          resolvedPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    logger.debug(`${LOG_PREFIX_MDX_LOADER} Extension resolution failed via index`, {
      normalizedPath,
      filePathWithoutExt,
    });
  }

  if (!isFramework && projectDir && !adapter.fs.resolveFile) {
    const localFs = getLocalFs();
    const normalizedProjectDir = stripTrailingSlashes(projectDir);
    const readProjectFile = readers?.project ?? ((path: string) => localFs.readTextFile(path));

    for (const prefix of DIRECTORY_PREFIXES) {
      for (const ext of MODULE_EXTENSIONS) {
        const absolutePath = join(normalizedProjectDir, prefix + filePathWithoutExt + ext);
        const result = await tryReadFile(absolutePath, readProjectFile);
        if (result) return result;
      }

      for (const ext of MODULE_EXTENSIONS) {
        const absolutePath = join(normalizedProjectDir, prefix, filePathWithoutExt, `index${ext}`);
        const result = await tryReadFile(absolutePath, readProjectFile);
        if (result) return result;
      }
    }

    logger.debug(`${LOG_PREFIX_MDX_LOADER} Extension resolution failed (no resolveFile)`, {
      normalizedPath,
      filePathWithoutExt,
      projectDir: normalizedProjectDir,
    });
  }

  if (!isFramework) return null;

  // Try to resolve framework files from multiple locations:
  // 1. FRAMEWORK_ROOT/src - source checkouts should prefer current source files
  // 2. EMBEDDED_SRC_DIR (dist/framework-src) - fallback for compiled binaries
  const localFs = getLocalFs();

  logger.debug(`${LOG_PREFIX_MDX_LOADER} Resolving framework file`, {
    normalizedPath,
    filePathWithoutJs,
    FRAMEWORK_ROOT,
    EMBEDDED_SRC_DIR: FRAMEWORK_EMBEDDED_SRC_DIR,
  });

  const resolvedFrameworkPath = await resolveFrameworkSourcePath(filePathWithoutJs, {
    fileSystem: localFs,
    extensions: hasKnownExt
      ? ["", ".src"]
      : [".tsx.src", ".ts.src", ".jsx.src", ".js.src", ".tsx", ".ts", ".jsx", ".js"],
    includeIndexFallback: false,
  });
  if (resolvedFrameworkPath) {
    const content =
      await (readers?.framework(resolvedFrameworkPath.path, resolvedFrameworkPath.lookupDir) ??
        localFs.readTextFile(resolvedFrameworkPath.path));
    logger.debug(`${LOG_PREFIX_MDX_LOADER} Found framework file`, {
      basePath: filePathWithoutJs,
      resolvedPath: resolvedFrameworkPath.path,
      lookupDir: resolvedFrameworkPath.lookupDir,
    });
    return { sourceCode: decodeContent(content), actualFilePath: resolvedFrameworkPath.path };
  }

  logger.debug(`${LOG_PREFIX_MDX_LOADER} Framework file not found`, {
    filePathWithoutJs,
    triedDirs: [join(FRAMEWORK_ROOT, "src"), FRAMEWORK_EMBEDDED_SRC_DIR],
    triedExtensions: [".tsx.src", ".ts.src", ".jsx.src", ".js.src", ".tsx", ".ts", ".jsx", ".js"],
  });

  return null;
}

export async function resolveFileWithExtension(
  relativePath: string,
  readFile: (path: string) => Promise<string | null>,
): Promise<{ content: string; resolvedPath: string; extension: string } | null> {
  const extensions = ["", ".tsx", ".ts", ".jsx", ".js", ".mdx"];

  for (const tryExt of extensions) {
    const tryPath = relativePath + tryExt;
    const content = await readFile(tryPath);
    if (content === null) continue;

    // `tryExt` is empty when `relativePath` already carries its own extension;
    // derive it in the same leading-dot form so loader lookups still match.
    const extension = tryExt || extname(tryPath);
    return { content, resolvedPath: tryPath, extension };
  }

  for (const tryExt of [".tsx", ".ts", ".jsx", ".js", ".mdx"]) {
    const tryPath = `${relativePath}/index${tryExt}`;
    const content = await readFile(tryPath);
    if (content === null) continue;

    return { content, resolvedPath: tryPath, extension: tryExt };
  }

  return null;
}
