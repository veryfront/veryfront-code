import * as pathHelper from "#veryfront/compat/path";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { realPath } from "#veryfront/platform/compat/fs.ts";
import { isWithinDirectory } from "#veryfront/security/path-validation.ts";
import { captureBoundedTextReader } from "#veryfront/platform/adapters/bounded-text-reader.ts";
import { isNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { READ_OPERATION_EXTENSION_PRIORITY } from "#veryfront/platform/adapters/fs/veryfront/extension-priority.ts";
import { stripKnownExtension } from "#veryfront/platform/adapters/fs/veryfront/stat-operations-helpers.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import { FILE_EXTENSIONS } from "./loader-helpers.ts";

interface ProjectBoundaryRoots {
  readonly configuredProject: string;
  /** Canonical source roots. Empty for adapter-only virtual projects. */
  readonly project: readonly string[];
  /** Canonical dependency roots explicitly owned by the project. */
  readonly dependencies: readonly string[];
}

export interface ProjectSourceFile {
  /** Logical path used for relative module resolution. */
  readonly logicalPath: string;
  /** Authorized path supplied to the adapter for I/O. */
  readonly readPath: string;
  readonly contents: string;
}

export interface ProjectSourceSnapshot {
  read(path: string): Promise<ProjectSourceFile>;
  readTextFile(path: string): Promise<string>;
  readTextFileWithinLimit(path: string, maximumBytes: number, label: string): Promise<string>;
  /**
   * The file an import of `path` names: the path as written, the path with a
   * file ending, or a folder's index file. Null when none is found.
   */
  locate(path: string): Promise<string | null>;
  /** Whether a read failed for another reason than that no such file exists. */
  hasFailedRead(): boolean;
}

/** Whether the path names a directory, which an import can do by mistake. */
function isDirectoryError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    if (current.name === "IsADirectory" || (current as { code?: unknown }).code === "EISDIR") {
      return true;
    }
    current = current.cause;
  }
  return false;
}

/** Whether a wrapped file system says that it has no such operation. */
function isNotSupportedError(error: unknown): boolean {
  return error instanceof Error && error.name === "NotSupportedError";
}

const unreadableSourceErrors = new WeakSet<object>();

/** Mark a build error that a failed source read caused, and return it. */
export function markUnreadableSource<T>(error: T): T {
  if (typeof error === "object" && error !== null) unreadableSourceErrors.add(error);
  return error;
}

/** Whether a build failed because source could not be read, so another try may succeed. */
export function isUnreadableSourceError(error: unknown): boolean {
  return typeof error === "object" && error !== null && unreadableSourceErrors.has(error);
}

export class ProjectBoundaryViolationError extends TypeError {
  override name = "ProjectBoundaryViolationError";
}

export function rethrowProjectBoundaryViolation(error: unknown): void {
  if (error instanceof ProjectBoundaryViolationError) throw error;
}

/** The order in which the server renderer looks for a folder's index file. */
const INDEX_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"];

/**
 * The file a virtual file system reads for `path`. Such a file system finds
 * `lib/x.ts` for `lib/x` by itself, and does not tell which file it read.
 */
async function locateVirtualFile(
  path: string,
  projectDir: string,
  resolveFile: (path: string) => Promise<string | null>,
): Promise<string | null> {
  const resolve = async (candidate: string) => {
    const found = await resolveFile(candidate);
    return found === null ? null : pathHelper.resolve(projectDir, found);
  };

  const found = await resolve(path);
  if (found === null || found === path) return found;

  const stem = stripKnownExtension(path, READ_OPERATION_EXTENSION_PRIORITY);
  const indexFiles = READ_OPERATION_EXTENSION_PRIORITY.map((ext) => `${stem}/index${ext}`);
  if (indexFiles.includes(found)) return found;

  // Files that differ only in their ending: name the one a read returns.
  for (const extension of READ_OPERATION_EXTENSION_PRIORITY) {
    const candidate = stem + extension;
    if (candidate === found || await resolve(candidate) === candidate) return candidate;
  }
  return null;
}

/** The first candidate for `path` that is a file on a file system that reads exact paths. */
async function locateExactFile(
  path: string,
  isFile: (path: string) => Promise<boolean>,
): Promise<string | null> {
  const candidates = [
    ...FILE_EXTENSIONS.map((extension) => path + extension),
    ...INDEX_EXTENSIONS.map((extension) => `${path}/index${extension}`),
  ];
  for (const candidate of candidates) {
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

async function canonicalPathIfPresent(path: string): Promise<string | null> {
  try {
    return pathHelper.resolve(await realPath(path));
  } catch {
    return null;
  }
}

async function resolveProjectRoots(projectDir: string): Promise<ProjectBoundaryRoots> {
  const configuredProject = pathHelper.resolve(projectDir);
  const canonicalProject = await canonicalPathIfPresent(configuredProject);
  const project = canonicalProject ? [canonicalProject] : [];

  // A dependency root is trusted only when its canonical target remains inside
  // this project. A project node_modules symlink to another host directory must
  // not turn that directory into an authorized source root.
  const dependencyCandidates = new Set([
    pathHelper.join(configuredProject, "node_modules"),
    ...(canonicalProject ? [pathHelper.join(canonicalProject, "node_modules")] : []),
  ]);
  const dependencies: string[] = [];
  for (const candidate of dependencyCandidates) {
    const canonical = await canonicalPathIfPresent(candidate);
    if (
      canonical &&
      project.some((root) => isWithinDirectory(root, canonical)) &&
      !dependencies.includes(canonical)
    ) {
      dependencies.push(canonical);
    }
  }

  return Object.freeze({
    configuredProject,
    project: Object.freeze(project),
    dependencies: Object.freeze(dependencies),
  });
}

function isWithinProjectBoundary(path: string, roots: ProjectBoundaryRoots): boolean {
  return roots.project.some((root) => isWithinDirectory(root, path)) ||
    roots.dependencies.some((root) => isWithinDirectory(root, path));
}

function boundaryViolation(path: string): ProjectBoundaryViolationError {
  return new ProjectBoundaryViolationError(
    `Import escapes the project directory: ${path}. ` +
      `API routes may only import project files and project-owned dependencies.`,
  );
}

async function resolveAuthorizedReadPath(
  path: string,
  roots: ProjectBoundaryRoots,
): Promise<string> {
  const logicalPath = pathHelper.resolve(path);
  if (
    !isWithinDirectory(roots.configuredProject, logicalPath) &&
    !isWithinProjectBoundary(logicalPath, roots)
  ) {
    throw boundaryViolation(path);
  }

  const canonical = await canonicalPathIfPresent(logicalPath);
  // Adapter-only projects intentionally have no corresponding host path. Their
  // adapter remains authoritative, after lexical project containment above.
  if (canonical === null) return logicalPath;
  if (isWithinProjectBoundary(canonical, roots)) return canonical;
  throw boundaryViolation(path);
}

/**
 * Capture project source through one canonical, memoized read boundary.
 *
 * All host-backed reads use the authorized canonical path. Repeated consumers
 * (dependency discovery, bundling, and post-build rewriting) receive the same
 * immutable source bytes rather than reopening a path that may have changed.
 */
export async function createProjectSourceSnapshot(
  projectDir: string,
  adapter: RuntimeAdapter,
): Promise<ProjectSourceSnapshot> {
  const roots = await resolveProjectRoots(projectDir);
  const snapshots = new Map<string, Promise<string>>();
  let failedRead = false;

  /**
   * Notes a failed read. A build may go on without a file, for example with the
   * next candidate path.
   */
  async function recordFailure<T>(
    read: () => Promise<T>,
    isContentError: (error: unknown) => boolean = () => false,
  ): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (!isNotFoundError(error) && !isDirectoryError(error) && !isContentError(error)) {
        failedRead = true;
      }
      throw error;
    }
  }

  async function read(path: string): Promise<ProjectSourceFile> {
    const logicalPath = pathHelper.resolve(path);
    const readPath = await resolveAuthorizedReadPath(logicalPath, roots);
    let contents = snapshots.get(readPath);
    if (!contents) {
      contents = recordFailure(() => adapter.fs.readFile(readPath));
      snapshots.set(readPath, contents);
    }

    return Object.freeze({
      logicalPath,
      readPath,
      contents: await contents,
    });
  }

  async function isFile(path: string): Promise<boolean> {
    const readPath = await resolveAuthorizedReadPath(path, roots);
    try {
      return (await recordFailure(() => adapter.fs.stat(readPath))).isFile;
    } catch (error) {
      if (isNotFoundError(error)) return false;
      throw error;
    }
  }

  async function locate(path: string): Promise<string | null> {
    const logicalPath = pathHelper.resolve(path);
    await resolveAuthorizedReadPath(logicalPath, roots);
    const { fs } = adapter;
    if (fs.resolveFile) {
      try {
        return await recordFailure(() =>
          locateVirtualFile(
            logicalPath,
            roots.configuredProject,
            (candidate) => fs.resolveFile!(candidate, { allowPagesPrefix: false }),
          ), isNotSupportedError);
      } catch (error) {
        if (!isNotSupportedError(error)) throw error;
      }
    }
    return typeof fs.stat === "function" ? await locateExactFile(logicalPath, isFile) : null;
  }

  return Object.freeze({
    read,
    locate,
    hasFailedRead: () => failedRead,
    async readTextFile(path: string): Promise<string> {
      return (await read(path)).contents;
    },
    async readTextFileWithinLimit(
      path: string,
      maximumBytes: number,
      label: string,
    ): Promise<string> {
      const logicalPath = pathHelper.resolve(path);
      const readPath = await resolveAuthorizedReadPath(logicalPath, roots);
      const existing = snapshots.get(readPath);
      if (existing) {
        const contents = await existing;
        if (utf8ByteLength(contents, maximumBytes) > maximumBytes) {
          throw new TypeError(`${label} exceeds ${maximumBytes} bytes`);
        }
        return contents;
      }

      const boundedReader = captureBoundedTextReader(
        adapter.fs,
        "Project source snapshot",
      );
      const contents = recordFailure(
        async () => (await boundedReader.readUtf8(readPath, maximumBytes, label)).content,
        // The reader names the label when it does not accept the contents. A
        // network failure can be a TypeError too.
        (error) => error instanceof TypeError && error.message.startsWith(label),
      );
      snapshots.set(readPath, contents);
      try {
        return await contents;
      } catch (error) {
        if (snapshots.get(readPath) === contents) snapshots.delete(readPath);
        throw error;
      }
    },
  });
}
