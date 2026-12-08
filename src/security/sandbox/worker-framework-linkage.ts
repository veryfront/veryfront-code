/**
 * Link framework imports in source that a project worker evaluates.
 *
 * A compiled binary's host realm links `veryfront` imports to `./_vf_*.mjs`
 * sidecar files written next to a temp `handler.mjs`. A worker imports
 * prepared source from a `data:` URL, which has no directory for a relative
 * specifier to resolve against. Worker-bound source therefore links each
 * framework import to the absolute URL of the embedded framework module
 * instead. The worker's compiled read scope already covers those modules, so
 * this grants it nothing new.
 *
 * @module security/sandbox/worker-framework-linkage
 */

import { fromFileUrl } from "#veryfront/compat/path";
import { isWithinDirectory } from "#veryfront/security/path-validation.ts";
import { getCompiledFrameworkReadPaths } from "./worker-permissions.ts";

/** Resolves a bare framework specifier to a module URL. */
export type FrameworkSpecifierResolver = (specifier: string) => string;

/** Resolve against the framework's own package exports. */
export const resolveFrameworkSpecifier: FrameworkSpecifierResolver = (specifier) =>
  import.meta.resolve(specifier);

export interface WorkerFrameworkLinkageOptions {
  resolve?: FrameworkSpecifierResolver;
  /** Directories a compiled project worker may read framework modules from. */
  readRoots?: readonly string[];
}

/** Whether `specifier` names the framework package or one of its subpaths. */
export function isFrameworkSpecifier(specifier: string): boolean {
  return specifier === "veryfront" || specifier.startsWith("veryfront/");
}

/**
 * Resolve one framework specifier to a `file:` URL a compiled project worker
 * can import. Throws rather than return a URL outside the worker's framework
 * read scope: such an import would fail inside the worker anyway, and failing
 * at preparation keeps the error on the host with a clear cause.
 */
export function resolveWorkerFrameworkModuleUrl(
  specifier: string,
  options: WorkerFrameworkLinkageOptions = {},
): string {
  if (!isFrameworkSpecifier(specifier)) {
    throw new TypeError(`Not a framework specifier: ${specifier}`);
  }
  const resolve = options.resolve ?? resolveFrameworkSpecifier;
  const readRoots = options.readRoots ?? getCompiledFrameworkReadPaths();

  const resolved = resolve(specifier);
  let url: URL;
  try {
    url = new URL(resolved);
  } catch {
    throw new TypeError(`Framework import ${specifier} did not resolve to a module URL`);
  }
  if (url.protocol !== "file:" || url.search !== "" || url.hash !== "") {
    throw new TypeError(`Framework import ${specifier} did not resolve to a local module`);
  }
  const path = fromFileUrl(url);
  if (!readRoots.some((root) => isWithinDirectory(root, path))) {
    throw new TypeError(
      `Framework import ${specifier} resolves outside the project worker's framework read scope`,
    );
  }
  return url.href;
}
