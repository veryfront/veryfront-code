import { NEVER_BROWSER_FILE } from "#veryfront/modules/server/browser-modules.ts";
import { MAX_SERVABLE_MODULE_SOURCE_BYTES } from "#veryfront/modules/server/module-limits.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { classifyBrowserModuleAbsoluteSourcePath } from "#veryfront/modules/server/browser-module-admission.ts";
import { isRSCEnabled } from "#veryfront/utils/feature-flags.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { relative } from "#veryfront/compat/path/index.ts";
import {
  getDirectory,
  isWithinDirectory,
  joinPath,
  normalizePath,
} from "#veryfront/utils/path-utils.ts";
import { isCanonicalNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { normalizeExtension } from "#veryfront/transforms/import-rewriter/url-builder.ts";
import { inspectBrowserModuleBoundary } from "./browser-module-boundary.ts";
import type { ResolveBrowserImportPattern } from "./browser-module-computed-imports.ts";

/** A bounded discovery read succeeded, but its bytes are not script text. */
export class BrowserModuleEncodingError extends TypeError {}

function matchesPattern(parts: string[], specifier: string): boolean {
  const prefix = parts[0];
  if (prefix === undefined || !specifier.startsWith(prefix)) return false;
  let cursor = prefix.length;
  for (const part of parts.slice(1, -1)) {
    const found = specifier.indexOf(part, cursor);
    if (found < 0) return false;
    cursor = found + part.length;
  }
  const tail = parts.at(-1)!;
  return specifier.endsWith(tail) && specifier.length - tail.length >= cursor;
}

function ignoredEntry(entry: { name: string; isSymlink?: boolean }): boolean {
  return !!entry.isSymlink || entry.name.startsWith(".") || entry.name === "node_modules" ||
    entry.name.includes("/") || entry.name.includes("\\") ||
    entry.name.includes(String.fromCharCode(0));
}

async function* directoryEntries(
  directory: string,
  adapter: RuntimeAdapter,
  chargeProbe: () => void,
) {
  try {
    for await (const entry of adapter.fs.readDir(directory)) {
      chargeProbe();
      yield entry;
    }
  } catch (error) {
    if (!isCanonicalNotFoundError(error)) throw error;
  }
}

async function isProjectDirectory(
  root: string,
  projectDir: string,
  adapter: RuntimeAdapter,
  chargeProbe: () => void,
): Promise<boolean> {
  // Check each component of the fixed prefix before listing it. A symlink
  // there would bypass the checks on entries discovered during recursion.
  let parent = normalizePath(projectDir);
  for (const segment of root.slice(parent.length).split("/").filter(Boolean)) {
    let found = false;
    for await (const entry of directoryEntries(parent, adapter, chargeProbe)) {
      if (entry.name !== segment) continue;
      if (!entry.isDirectory || ignoredEntry(entry)) return false;
      found = true;
      break;
    }
    if (!found) return false;
    parent = normalizePath(joinPath(parent, segment));
  }
  return true;
}

async function* listFiles(
  root: string,
  projectDir: string,
  adapter: RuntimeAdapter,
  chargeProbe: () => void,
  recursive: boolean,
): AsyncGenerator<string> {
  if (!await isProjectDirectory(root, projectDir, adapter, chargeProbe)) return;
  const directories = [root];
  while (directories.length) {
    const directory = directories.pop()!;
    for await (const entry of directoryEntries(directory, adapter, chargeProbe)) {
      const path = normalizePath(joinPath(directory, entry.name));
      if (ignoredEntry(entry) || !isWithinDirectory(projectDir, path)) continue;
      if (recursive && entry.isDirectory) directories.push(path);
      if (entry.isFile) yield path;
    }
  }
}

async function admittedTarget(
  path: string,
  projectDir: string,
  readSource: (path: string) => Promise<string>,
  config?: VeryfrontConfig,
  deferServerOnly = false,
): Promise<boolean> {
  const policy = classifyBrowserModuleAbsoluteSourcePath(path, projectDir, {
    config,
    rscEnabled: isRSCEnabled(config),
  });
  if (policy.protectionReason || NEVER_BROWSER_FILE.test(relative(projectDir, path))) return false;
  if (!/\.(?:[cm]?[jt]sx?)$/i.test(path)) return true;
  const source = await readSource(path);
  if (utf8ByteLength(source, MAX_SERVABLE_MODULE_SOURCE_BYTES) > MAX_SERVABLE_MODULE_SOURCE_BYTES) {
    return false;
  }
  // These are dependencies of an admitted browser entry. Like static imports,
  // they inherit its client boundary; server-only restrictions still apply.
  const violation = await inspectBrowserModuleBoundary(source, path);
  return !violation || (deferServerOnly && violation.kind !== "parse-error");
}

async function isScriptTarget(
  path: string,
  readSource: (path: string) => Promise<string>,
): Promise<boolean> {
  if (/\.(?:[cm]?[jt]sx?)$/.test(path)) return true;
  if (/\.[^/]+$/.test(path)) return false;
  let source: string;
  try {
    source = await readSource(path);
  } catch (error) {
    if (error instanceof BrowserModuleEncodingError) return false;
    throw error;
  }
  return (await inspectBrowserModuleBoundary(source, path))?.kind !== "parse-error";
}

/** Resolve browser patterns through the same bounded reader as static browser imports. */
export function createBrowserImportPatternResolver(
  filePath: string,
  projectDir: string,
  adapter: RuntimeAdapter,
  readSource: (path: string) => Promise<string>,
  chargeProbe: () => void,
  config?: VeryfrontConfig,
  deferServerOnly = false,
): ResolveBrowserImportPattern {
  return async (parts, exact = false) => {
    const prefix = parts[0];
    if (prefix === undefined || parts.length < 2) return [];
    const folder = prefix.slice(0, prefix.lastIndexOf("/") + 1);
    const root = normalizePath(joinPath(getDirectory(filePath), folder));
    if (!isWithinDirectory(projectDir, root)) return [];
    const targets = new Map<string, string>();
    // A wildcard within a filename only matches that directory.
    const recursive = !exact || prefix === folder ||
      parts.slice(1).some((part) => part.includes("/"));
    for await (const path of listFiles(root, projectDir, adapter, chargeProbe, recursive)) {
      const name = relative(root, path).replaceAll("\\", "/");
      const specifier = folder + name;
      const address = exact || matchesPattern(parts, specifier)
        ? specifier
        : normalizeExtension(specifier);
      if (
        !matchesPattern(parts, address) ||
        (!exact && !await isScriptTarget(path, readSource)) ||
        !await admittedTarget(path, projectDir, readSource, config, deferServerOnly)
      ) continue;
      // Prefer a file whose authored extension matches the address.
      if (!targets.has(address) || address === specifier) targets.set(address, specifier);
    }
    return [...targets].sort(([a], [b]) => a.localeCompare(b)).map(([specifier, path]) => ({
      specifier,
      path,
    }));
  };
}
