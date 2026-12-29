import { NEVER_BROWSER_FILE } from "#veryfront/modules/server/browser-modules.ts";
import { MAX_SERVABLE_MODULE_SOURCE_BYTES } from "#veryfront/modules/server/module-limits.ts";
import { utf8ByteLength } from "#veryfront/utils/utf8-byte-length.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { resolve } from "#veryfront/extensions/contracts.ts";
import type { ASTNode, CodeParser } from "#veryfront/extensions/parser/index.ts";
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

async function* listScripts(
  root: string,
  projectDir: string,
  adapter: RuntimeAdapter,
  chargeProbe: () => void,
): AsyncGenerator<string> {
  const directories = [root];
  while (directories.length) {
    const directory = directories.pop()!;
    for await (const entry of directoryEntries(directory, adapter, chargeProbe)) {
      const path = normalizePath(joinPath(directory, entry.name));
      if (ignoredEntry(entry) || !isWithinDirectory(projectDir, path)) continue;
      if (entry.isDirectory) directories.push(path);
      if (entry.isFile && /\.(?:[cm]?[jt]sx?)$/.test(path)) yield path;
    }
  }
}

async function hasServerMarker(source: string, path: string): Promise<boolean> {
  const parser = resolve<CodeParser>("CodeParser");
  const ast = await parser.parse({ code: source, filePath: path });
  let found = false;
  parser.traverse(ast, {
    ImportDeclaration: ({ node }) => {
      const value = (node.source as ASTNode)?.value;
      if (typeof value === "string" && /^(?:npm:)?server-only(?:@[^/]*)?$/.test(value)) {
        found = true;
      }
    },
  });
  return found;
}

async function admittedTarget(
  path: string,
  projectDir: string,
  readSource: (path: string) => Promise<string>,
  config?: VeryfrontConfig,
): Promise<boolean> {
  const policy = classifyBrowserModuleAbsoluteSourcePath(path, projectDir, {
    config,
    rscEnabled: isRSCEnabled(config),
  });
  if (policy.protectionReason || NEVER_BROWSER_FILE.test(relative(projectDir, path))) return false;
  const source = await readSource(path);
  if (utf8ByteLength(source, MAX_SERVABLE_MODULE_SOURCE_BYTES) > MAX_SERVABLE_MODULE_SOURCE_BYTES) {
    return false;
  }
  // These are dependencies of an admitted browser entry. Like static imports,
  // they inherit its client boundary; server-only restrictions still apply.
  if (await inspectBrowserModuleBoundary(source, path)) return false;
  return !await hasServerMarker(source, path);
}

/** Resolve script patterns through the same bounded reader as static browser imports. */
export function createBrowserImportPatternResolver(
  filePath: string,
  projectDir: string,
  adapter: RuntimeAdapter,
  readSource: (path: string) => Promise<string>,
  chargeProbe: () => void,
  config?: VeryfrontConfig,
): ResolveBrowserImportPattern {
  return async (parts) => {
    const prefix = parts[0];
    if (prefix === undefined || parts.length < 2) return [];
    const root = normalizePath(
      joinPath(getDirectory(filePath), prefix.slice(0, prefix.lastIndexOf("/") + 1)),
    );
    if (!isWithinDirectory(projectDir, root)) return [];
    const targets = new Map<string, string>();
    for await (const path of listScripts(root, projectDir, adapter, chargeProbe)) {
      let specifier = relative(getDirectory(filePath), path).replaceAll("\\", "/");
      if (!specifier.startsWith(".")) specifier = "./" + specifier;
      const address = matchesPattern(parts, specifier) ? specifier : normalizeExtension(specifier);
      if (
        !matchesPattern(parts, address) ||
        !await admittedTarget(path, projectDir, readSource, config)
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
