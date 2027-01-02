import * as pathHelper from "#veryfront/compat/path";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { realPath } from "#veryfront/platform/compat/fs.ts";
import { isWithinDirectory } from "#veryfront/security/path-validation.ts";
import { captureBoundedTextReader } from "#veryfront/platform/adapters/bounded-text-reader.ts";
import { isNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import {
  isExtendedFSAdapter,
  isVirtualFilesystem,
} from "#veryfront/platform/adapters/fs/wrapper.ts";
import { READ_OPERATION_EXTENSION_PRIORITY } from "#veryfront/platform/adapters/fs/veryfront/extension-priority.ts";
import { stripKnownExtension } from "#veryfront/platform/adapters/fs/veryfront/stat-operations-helpers.ts";
import { wrapWithCurrentContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import { MAX_WORKER_MODULE_SOURCE_BYTES } from "#veryfront/security/sandbox/worker-types.ts";
import { FILE_EXTENSIONS, getLoaderForFile } from "./loader-helpers.ts";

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
   * file ending, or a folder's index file. Null when none is found. A build
   * asks once per path, so a failed lookup fails every use of that path.
   */
  locate(path: string): Promise<string | null>;
  /**
   * Starts reading files that the build is about to ask for one by one. Only
   * the build's own use of a file counts: a file it never asks for cannot fail
   * it. Does nothing for local files.
   */
  readAhead(paths: readonly string[]): void;
  /** Starts no further read ahead, because the build has ended. */
  stopReadingAhead(): void;
  /** Whether a read failed for another reason than that no such file exists. */
  hasFailedRead(): boolean;
  /** Whether a file was refused because it is longer than `maxFileBytes`. */
  hasRefusedLongFile(): boolean;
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

/** What a file system answers for a path that no file can be read from, now or later. */
const UNREADABLE_PATH_CODES = new Set<unknown>(["EACCES", "EPERM", "ELOOP", "ENODATA"]);
/** Deno's names for the same answers. Its errors can come without a code. */
const UNREADABLE_PATH_NAMES = new Set(["PermissionDenied", "NotCapable", "FilesystemLoop"]);

/**
 * Whether an import goes on to its next candidate path after this error. A
 * hosted project's missing file can arrive as the API's plain 404.
 */
function isUnusablePathError(error: unknown): boolean {
  if (isNotFoundError(error) || isDirectoryError(error)) return true;
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const { status, code } = current as { status?: unknown; code?: unknown };
    const isUnreadable = UNREADABLE_PATH_CODES.has(code) || UNREADABLE_PATH_NAMES.has(current.name);
    if (status === 404 || isUnreadable) return true;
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

/** How many files of one build are read ahead at the same time. */
const MAX_READS_AHEAD = 32;
/** Reading ahead pauses while this much waits for the build to use it. */
const MAX_UNUSED_FILES_AHEAD = 128;
const MAX_UNUSED_LENGTH_AHEAD = 8 * 1024 * 1024;

class SourceTooLongError extends RangeError {
  constructor() {
    super("A source file is too long to read in the background");
  }
}

export class ProjectBoundaryViolationError extends TypeError {
  override name = "ProjectBoundaryViolationError";
}

export function rethrowProjectBoundaryViolation(error: unknown): void {
  if (error instanceof ProjectBoundaryViolationError) throw error;
}

/** The order in which the server renderer looks for a module's file and a folder's index file. */
const MODULE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"];

/** The endings of a file that a hosted project reads for a path without an ending. */
const HOSTED_FILE_EXTENSIONS = [...FILE_EXTENSIONS, ...READ_OPERATION_EXTENSION_PRIORITY];

/** A bounded read of a bare stem may itself try extensions. Probe named files first. */
function identityCandidates(path: string, stem: string): string[] {
  if (path.endsWith(".mjs")) return [path];
  const named = READ_OPERATION_EXTENSION_PRIORITY.map((extension) => stem + extension);
  if (path !== stem) return [path, ...named.filter((candidate) => candidate !== path)];
  named.push(stem + ".mjs");
  return pathHelper.basename(path).includes(".") ? [path, ...named] : [...named, path];
}

/** The first ending with which the folder's listing has a file of this path's name. */
function findExtension(
  names: ReadonlySet<string> | null,
  path: string,
  extensions: readonly string[],
): string | undefined {
  const name = pathHelper.basename(path);
  return extensions.find((extension) => names?.has(name + extension));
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
 * `maxFileBytes` refuses a longer file before any of it is read. `signal` ends
 * reading ahead when the build runs out of time.
 */
export async function createProjectSourceSnapshot(
  projectDir: string,
  adapter: RuntimeAdapter,
  { maxFileBytes, signal: buildSignal }: { maxFileBytes?: number; signal?: AbortSignal } = {},
): Promise<ProjectSourceSnapshot> {
  const roots = await resolveProjectRoots(projectDir);
  const snapshots = new Map<string, Promise<string>>();
  const files = new Map<string, Promise<ProjectSourceFile>>();
  const listings = new Map<string, Promise<ReadonlySet<string> | null>>();
  let failedRead = false;
  let refusedLongFile = false;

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

  /**
   * The size of the file that reading `path` gives. Without a file of that name,
   * a hosted read takes one with another ending, which `stat` does not look for.
   */
  async function sizeOf(path: string, signal?: AbortSignal): Promise<number> {
    const { fs } = adapter;
    const candidates = [path];
    if (isExtendedFSAdapter(fs)) {
      const stem = stripKnownExtension(path, READ_OPERATION_EXTENSION_PRIORITY);
      candidates.push(...READ_OPERATION_EXTENSION_PRIORITY.map((extension) => stem + extension));
    }
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      try {
        const info = await fs.stat(candidate);
        if (!info.isDirectory) return info.size;
      } catch (error) {
        if (!isUnusablePathError(error)) throw error;
      }
    }
    // The read reports what is missing.
    return 0;
  }

  /**
   * The signal only keeps a read from starting. Builds share their running reads,
   * so none of them may end one.
   */
  async function readContents(readPath: string, signal?: AbortSignal): Promise<string> {
    if (maxFileBytes !== undefined && await sizeOf(readPath, signal) > maxFileBytes) {
      throw new SourceTooLongError();
    }
    signal?.throwIfAborted();
    return await adapter.fs.readFile(readPath);
  }

  /** What was read ahead and the build has not used so far. */
  const ahead = new Map<string, { contents: Promise<string>; length: number }>();
  /** Walked by position: taking the first entry of a very long list is slow. */
  const waitingAhead: string[] = [];
  let nextAhead = 0;
  const buildEnd = new AbortController();
  let readersAhead = 0;
  let unusedLength = 0;

  const mayReadAhead = () =>
    !buildEnd.signal.aborted && nextAhead < waitingAhead.length &&
    ahead.size < MAX_UNUSED_FILES_AHEAD && unusedLength < MAX_UNUSED_LENGTH_AHEAD;

  async function readWaitingAhead(): Promise<void> {
    while (mayReadAhead()) {
      const path = waitingAhead[nextAhead++]!;
      if (files.has(path)) continue;
      try {
        const readPath = await resolveAuthorizedReadPath(path, roots);
        if (buildEnd.signal.aborted || snapshots.has(readPath) || ahead.has(readPath)) continue;
        const entry = { contents: readContents(readPath, buildEnd.signal), length: 0 };
        ahead.set(readPath, entry);
        const { length } = await entry.contents;
        if (ahead.get(readPath) !== entry) continue;
        entry.length = length;
        unusedLength += length;
      } catch {
        /* expected: the build gets the same error if it asks for this file */
      }
    }
  }

  // The bundler calls plugins outside the request, see `locate`.
  const startReadersAhead = wrapWithCurrentContext((): void => {
    while (readersAhead < MAX_READS_AHEAD && mayReadAhead()) {
      readersAhead++;
      void readWaitingAhead().finally(() => readersAhead--);
    }
  });

  function readAhead(paths: readonly string[]): void {
    if (buildEnd.signal.aborted || !isVirtualFilesystem(adapter.fs)) return;
    for (const path of paths) waitingAhead.push(pathHelper.resolve(path));
    startReadersAhead();
  }

  /** The running or finished read of a file the build now uses. */
  function takeReadAhead(readPath: string): Promise<string> | undefined {
    const entry = ahead.get(readPath);
    if (entry === undefined) return undefined;
    ahead.delete(readPath);
    unusedLength -= entry.length;
    startReadersAhead();
    return entry.contents;
  }

  function stopReadingAhead(): void {
    buildEnd.abort();
    waitingAhead.length = 0;
    ahead.clear();
  }
  if (buildSignal?.aborted) stopReadingAhead();
  else buildSignal?.addEventListener("abort", stopReadingAhead, { once: true });

  // A path is authorized once per build, so every use of it gets one file.
  function read(path: string): Promise<ProjectSourceFile> {
    const logicalPath = pathHelper.resolve(path);
    let file = files.get(logicalPath);
    if (!file) {
      file = readUncached(logicalPath);
      files.set(logicalPath, file);
    }
    return file;
  }

  async function readUncached(
    logicalPath: string,
    authorized?: string,
  ): Promise<ProjectSourceFile> {
    const readPath = authorized ?? await resolveAuthorizedReadPath(logicalPath, roots);
    let contents = snapshots.get(readPath);
    if (!contents) {
      contents = recordFailure(
        () => takeReadAhead(readPath) ?? readContents(readPath),
        (error) => {
          const tooLong = error instanceof SourceTooLongError;
          if (tooLong) refusedLongFile = true;
          return tooLong;
        },
      );
      snapshots.set(readPath, contents);
    }

    return Object.freeze({
      logicalPath,
      readPath,
      contents: await contents,
    });
  }

  async function readText(path: string): Promise<string> {
    return (await read(path)).contents;
  }

  /** The first path that can be read. A path that fails for now is never skipped. */
  async function firstReadable(paths: string[]): Promise<string | null> {
    for (const path of paths) {
      try {
        return (await read(path)).logicalPath;
      } catch (error) {
        if (!isUnusablePathError(error)) throw error;
      }
    }
    return null;
  }

  /** The names of the files in a folder, or null when it cannot be listed. */
  async function listFilesUncached(folder: string): Promise<ReadonlySet<string> | null> {
    const names = new Set<string>();
    const { fs } = adapter;
    if (typeof fs.readDir !== "function") return null;
    try {
      const readPath = await resolveAuthorizedReadPath(folder, roots);
      await recordFailure(async () => {
        for await (const entry of fs.readDir(readPath)) {
          if (!entry.isDirectory) names.add(entry.name);
        }
      }, isNotSupportedError);
    } catch (error) {
      const hasNoListing = isUnusablePathError(error) || isNotSupportedError(error) ||
        error instanceof ProjectBoundaryViolationError;
      if (!hasNoListing) throw error;
      return null;
    }
    return names;
  }

  function listFiles(folder: string): Promise<ReadonlySet<string> | null> {
    let names = listings.get(folder);
    if (!names) {
      names = listFilesUncached(folder);
      listings.set(folder, names);
    }
    return names;
  }

  /** The listed file, unless reading it shows that `path` was read from another one. */
  async function sameFile(path: string, listedPath: string): Promise<string> {
    if (await firstReadable([listedPath]) === null) return path;
    const [read, listed] = await Promise.all([readText(path), readText(listedPath)]);
    return read === listed ? listedPath : path;
  }

  function sourceChanged(): never {
    failedRead = true;
    throw new TypeError("Project source changed during module resolution");
  }

  // The bundler may resolve the recovered filename again before loading it.
  // Keep the bytes that established its identity for both kinds of read.
  async function rememberExactFile(logicalPath: string, readPath: string, contents: string) {
    if (!snapshots.has(readPath)) snapshots.set(readPath, Promise.resolve(contents));
    if (!files.has(logicalPath)) {
      files.set(logicalPath, readUncached(logicalPath, readPath));
    }
    const file = await read(logicalPath);
    if (file.readPath !== readPath || file.contents !== contents) sourceChanged();
    if (!located.has(logicalPath)) located.set(logicalPath, Promise.resolve(logicalPath));
    return logicalPath;
  }

  async function locateUncached(path: string): Promise<string | null> {
    const readable = await firstReadable(FILE_EXTENSIONS.map((extension) => path + extension));
    // A virtual file system reads `x.ts` for `x`, and for `x.js`, without
    // saying so. Only a path that would be taken for plain JavaScript needs
    // the file's real name.
    const isAmbiguous = readable === path && getLoaderForFile(path) === "js";
    if (readable !== null && !isAmbiguous) return readable;

    const stem = stripKnownExtension(path, READ_OPERATION_EXTENSION_PRIORITY);
    if (readable === null) return stem === path ? await folderIndex(path) : await typedFile(path);

    const names = await listFiles(pathHelper.dirname(path));
    if (names === null && typeof adapter.fs.readFileBytesWithinLimit === "function") {
      // A hosted compatibility read can answer an extensionless name from
      // an .mjs file even without a listing. Recover its name with the exact
      // reader before the worker decides whether to register its exports.
      const reader = captureBoundedTextReader(adapter.fs, "Project source identity");
      const original = await readText(path);
      for (const candidate of identityCandidates(path, stem)) {
        const authorized = await resolveAuthorizedReadPath(candidate, roots);
        try {
          const exact = await recordFailure(
            () => reader.readUtf8(authorized, MAX_WORKER_MODULE_SOURCE_BYTES, "Project source"),
            (error) => error instanceof TypeError && error.message.startsWith("Project source"),
          );
          // A sibling may still have the old contents. Only a missing file
          // allows probing another name in the adapter's resolution order.
          if (exact.content !== original) sourceChanged();
          return rememberExactFile(candidate, authorized, exact.content);
        } catch (error) {
          if (!isNotFoundError(error) && (error as { status?: number } | null)?.status !== 404) {
            throw error;
          }
        }
      }
      sourceChanged();
    }
    // A file system can also ignore the case of a name.
    const written = pathHelper.basename(path).toLowerCase();
    if ([...names ?? []].some((name) => name.toLowerCase() === written)) return path;
    const extension = findExtension(names, stem, READ_OPERATION_EXTENSION_PRIORITY);
    return extension === undefined ? path : await sameFile(path, stem + extension);
  }

  /** The index file of a folder, unless a file has the folder's name and only its read failed. */
  async function folderIndex(path: string): Promise<string | null> {
    const siblings = await listFiles(pathHelper.dirname(path));
    if (!siblings) return null;
    const { fs } = adapter;
    const isHosted = isExtendedFSAdapter(fs) && fs.isVeryfrontAdapter();
    const taken = isHosted ? HOSTED_FILE_EXTENSIONS : FILE_EXTENSIONS;
    if (findExtension(siblings, path, taken) !== undefined) return null;
    const index = pathHelper.join(path, "index");
    const extension = findExtension(await listFiles(path), index, MODULE_EXTENSIONS);
    return extension === undefined ? null : index + extension;
  }

  /** TypeScript lets `x.js` name the file `x.ts`. Other endings name one file. */
  async function typedFile(path: string): Promise<string | null> {
    if (!/\.jsx?$/.test(path)) return null;
    const names = await listFiles(pathHelper.dirname(path));
    if (names?.has(pathHelper.basename(path))) return null;
    const stem = stripKnownExtension(path, READ_OPERATION_EXTENSION_PRIORITY);
    const extension = findExtension(names, stem, MODULE_EXTENSIONS);
    return extension === undefined ? null : stem + extension;
  }

  const located = new Map<string, Promise<string | null>>();
  // The bundler calls plugins outside the request, and a hosted project's
  // files are found through the request's context.
  const locate = wrapWithCurrentContext((path: string): Promise<string | null> => {
    const logicalPath = pathHelper.resolve(path);
    let result = located.get(logicalPath);
    if (!result) {
      result = locateUncached(logicalPath);
      located.set(logicalPath, result);
    }
    return result;
  });

  return Object.freeze({
    read,
    locate,
    readAhead,
    stopReadingAhead,
    hasFailedRead: () => failedRead,
    hasRefusedLongFile: () => refusedLongFile,
    readTextFile: readText,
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
