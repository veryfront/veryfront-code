/**
 * File Discovery
 *
 * Utilities for finding TypeScript files in directories.
 */

import { isNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { DiscoveryUnavailableError, type FileDiscoveryContext } from "./types.ts";

function sourceUnavailable(error: unknown): DiscoveryUnavailableError {
  return new DiscoveryUnavailableError("Project source could not be read", { cause: error });
}

/** Handles a failed scan: ends the discovery where the context asks for that, else reports it. */
function handleReadError(context: FileDiscoveryContext, file: string, error: unknown): void {
  if (error instanceof DiscoveryUnavailableError) throw error;
  if (context.abortOnReadError) throw sourceUnavailable(error);
  context.onReadError?.(file, error);
}

/** Runs one read; its failure ends the discovery where the context asks for that. */
export async function readProjectSource<T>(
  context: FileDiscoveryContext,
  read: () => T | Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw context.abortOnReadError ? sourceUnavailable(error) : error;
  }
}

/**
 * Whether a source path exists. `exists()` may answer `false` for a path it
 * could not look up, so a context that must not lose files reads the path's
 * metadata and takes only a not-found answer as absent.
 */
export async function projectPathExists(
  path: string,
  context: FileDiscoveryContext,
): Promise<boolean> {
  const { fsAdapter } = context;
  if (!context.abortOnReadError) {
    if (fsAdapter) return await fsAdapter.exists(path);
    return (await getNodeDeps(context)).fs.existsSync(path);
  }
  try {
    if (fsAdapter) await fsAdapter.stat(path);
    else (await getNodeDeps(context)).fs.statSync(path);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw sourceUnavailable(error);
  }
}

/**
 * Find all TypeScript files in a directory recursively
 */
async function findFilesByExtension(
  dir: string,
  context: FileDiscoveryContext,
  extensions: readonly string[],
): Promise<string[]> {
  const files: string[] = [];

  try {
    if (context.fsAdapter) {
      if (!(await projectPathExists(dir, context))) return files;

      for await (const entry of context.fsAdapter.readDir(dir)) {
        const filePath = `${dir}/${entry.name}`;

        if (entry.isFile && extensions.some((extension) => entry.name.endsWith(extension))) {
          files.push(`file://${filePath}`);
          continue;
        }

        if (entry.isDirectory) {
          files.push(...(await findFilesByExtension(filePath, context, extensions)));
        }
      }

      return files;
    }

    const { fs, path } = await getNodeDeps(context);
    if (!(await projectPathExists(dir, context))) return files;

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const filePath = path.join(dir, entry.name);

      if (entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))) {
        files.push(`file://${path.resolve(filePath)}`);
        continue;
      }

      if (entry.isDirectory()) {
        files.push(...(await findFilesByExtension(filePath, context, extensions)));
      }
    }
  } catch (error) {
    handleReadError(context, dir, error);
    return files;
  }

  return files;
}

/**
 * Get Node.js fs and path modules (cached on context).
 *
 * Only called when no fsAdapter is present — callers must guard accordingly.
 */
async function getNodeDeps(
  context: FileDiscoveryContext,
): Promise<{ fs: typeof import("node:fs"); path: typeof import("node:path") }> {
  if (context.nodeDeps) return context.nodeDeps;

  const [fsModule, pathModule] = await Promise.all([import("node:fs"), import("node:path")]);
  context.nodeDeps = { fs: fsModule, path: pathModule };
  return context.nodeDeps;
}

/**
 * Find all TypeScript files in a directory recursively.
 */
export function findTypeScriptFiles(
  dir: string,
  context: FileDiscoveryContext,
): Promise<string[]> {
  return findFilesByExtension(dir, context, [".ts", ".tsx"]);
}

/**
 * Find all Markdown files in a directory recursively.
 */
export function findMarkdownFiles(
  dir: string,
  context: FileDiscoveryContext,
): Promise<string[]> {
  return findFilesByExtension(dir, context, [".md"]);
}

export async function readDiscoveryTextFile(
  fileUrl: string,
  context: FileDiscoveryContext,
): Promise<string> {
  const path = fileUrl.replace(/^file:\/\//, "");

  return await readProjectSource(context, async () => {
    if (context.fsAdapter) return await context.fsAdapter.readFile(path);
    const { fs } = await getNodeDeps(context);
    return fs.readFileSync(path, "utf-8");
  });
}

/** A single top-level entry inside a discovery directory. */
export type DiscoveryDirectoryEntry = {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
};

/** Lists the immediate (non-recursive) entries of a discovery directory. */
export async function listDiscoveryDirectoryEntries(
  dir: string,
  context: FileDiscoveryContext,
): Promise<DiscoveryDirectoryEntry[]> {
  const entries: DiscoveryDirectoryEntry[] = [];

  try {
    if (context.fsAdapter) {
      if (!(await projectPathExists(dir, context))) return entries;

      for await (const entry of context.fsAdapter.readDir(dir)) {
        entries.push({
          name: entry.name,
          isFile: entry.isFile,
          isDirectory: entry.isDirectory,
        });
      }

      return entries;
    }

    const { fs } = await getNodeDeps(context);
    if (!(await projectPathExists(dir, context))) return entries;

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      entries.push({
        name: entry.name,
        isFile: entry.isFile(),
        isDirectory: entry.isDirectory(),
      });
    }
  } catch (error) {
    handleReadError(context, dir, error);
    return entries;
  }

  return entries;
}

/** Returns true when a discovery file exists (fsAdapter-aware). */
export async function discoveryFileExists(
  path: string,
  context: FileDiscoveryContext,
): Promise<boolean> {
  try {
    return await projectPathExists(path, context);
  } catch (error) {
    handleReadError(context, path, error);
    return false;
  }
}
