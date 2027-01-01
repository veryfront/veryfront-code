/**
 * Which files a release sends for an address that names them, when its pages list only
 * their own files and load them by hash.
 *
 * @module modules/server/module-address
 */

import { releaseAssetUrl } from "#veryfront/release-assets/constants.ts";
import { isManifestUnread } from "#veryfront/release-assets/manifest-cache.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
import { isPageFileListsEnabled } from "#veryfront/release-assets/page-file-lists-setting.ts";
import { extractDependencyPinningPathKey } from "#veryfront/transforms/import-rewriter/url-builder.ts";
import { stripJsonImportAttributes } from "#veryfront/transforms/esm/import-attributes.ts";
import { replaceSpecifiers } from "#veryfront/transforms/esm/lexer.ts";
import { serverLogger } from "#veryfront/utils";
import type { BrowserModules } from "./browser-modules.ts";
import {
  type BrowserModuleScope,
  getBrowserModules,
  getReleaseManifestForPage,
  needsOwnFileLists,
} from "./project-browser-modules.ts";

const logger = serverLogger.component("module-address");

/**
 * How a release answers for the address of a file. `unavailable` is for a moment in which
 * the release's list can't be read.
 */
export type ModuleAddress =
  | { access: "closed" | "unavailable"; useHashes?: never }
  | { access: "open" | "named"; useHashes?: (code: string, address: URL) => Promise<string> };

/**
 * Whether the release sends a file for its address. Pages that list only their own files
 * load them by hash. Only code of the project can still name others.
 */
export async function checkModuleAddress(
  scope: BrowserModuleScope,
  path: string,
): Promise<ModuleAddress> {
  if (!scope.releaseId || !isPageFileListsEnabled(scope.projectId)) return { access: "open" };
  const manifest = await getReleaseManifestForPage(scope.releaseId, scope);
  if (!manifest) return { access: await isUnavailable(scope) ? "unavailable" : "open" };
  const collected = await getBrowserModules(scope);
  if (!collected) return { access: "unavailable" };
  if (!manifest.links) return { access: "open" };
  // A file that could not be read may be the one that names this file.
  const refused = { access: manifest.isPartial ? "unavailable" : "closed" } as const;
  if (!Object.hasOwn(manifest.modules, path)) {
    // Files that only the server loads have no asset either. A standalone server reads
    // files that can be newer than the release, so it checks them by itself.
    if (!scope.isStandalone && !collected.paths.has(path)) return refused;
    logger.info("Sent a file by its address because the release has no asset for it", {
      projectId: scope.projectId,
      releaseId: scope.releaseId,
      path,
    });
    // It imports listed files, and those answer only by hash.
    return { access: "open", useHashes: await createHashRewriter(manifest, collected, scope) };
  }
  if (!collected.addressed.has(path)) return refused;
  return { access: "named", useHashes: await createHashRewriter(manifest, collected, scope) };
}

/** True when the release has a list that could not be read, and its pages may need it. */
async function isUnavailable(scope: BrowserModuleScope): Promise<boolean> {
  return Boolean(scope.releaseId) && isManifestUnread(scope.releaseId!) &&
    await needsOwnFileLists(scope);
}

/** Lets code that is sent by its address import other files by hash. */
async function createHashRewriter(
  manifest: ReleaseAssetManifest,
  collected: BrowserModules,
  scope: BrowserModuleScope,
): Promise<(code: string, address: URL) => Promise<string>> {
  // A standalone server looks files up in another order than a hosted release.
  const modules = scope.isStandalone
    ? await getBrowserModules({ ...scope, releaseId: null }) ?? collected
    : collected;
  const findListed = (specifier: string, address: URL): string | null => {
    if (!/^(?:\.{0,2}\/|https?:)/.test(specifier)) return null;
    const url = URL.parse(specifier, address);
    if (url?.origin !== address.origin || !url.pathname.startsWith("/_vf_modules/")) return null;
    const file = modules.findFile(extractDependencyPinningPathKey(url.pathname).pathname);
    return file !== undefined && Object.hasOwn(manifest.modules, file) ? file : null;
  };
  return async (code, address) => {
    // Release assets hold JSON files as JavaScript, which an import as JSON refuses.
    const prepared = await stripJsonImportAttributes(
      code,
      (specifier) => findListed(specifier, address)?.endsWith(".json") === true,
    );
    return await replaceSpecifiers(prepared, (specifier) => {
      const file = findListed(specifier, address);
      return file === null ? null : releaseAssetUrl(manifest.modules[file]!.contentHash, "js");
    });
  };
}

/** The rewriter for other code that the release sends by an address, such as a snippet. */
export async function getHashRewriter(
  scope: BrowserModuleScope,
): Promise<((code: string, address: URL) => Promise<string>) | null> {
  if (!scope.releaseId || !isPageFileListsEnabled(scope.projectId)) return null;
  const manifest = await getReleaseManifestForPage(scope.releaseId, scope);
  const modules = manifest?.links ? await getBrowserModules(scope) : null;
  return manifest && modules ? await createHashRewriter(manifest, modules, scope) : null;
}

/**
 * Tells which files pages load by their address. Null when that is all of them, and
 * `unavailable` when the release's list can't be read.
 */
export async function findUnlistedFiles(
  scope: BrowserModuleScope,
): Promise<((path: string) => boolean) | "unavailable" | null> {
  if (!scope.releaseId || !isPageFileListsEnabled(scope.projectId)) return null;
  const manifest = await getReleaseManifestForPage(scope.releaseId, scope);
  if (!manifest) return await isUnavailable(scope) ? "unavailable" : null;
  const collected = await getBrowserModules(scope);
  if (!collected) return "unavailable";
  if (!manifest.links) return null;
  return (path) => collected.paths.has(path) && !Object.hasOwn(manifest.modules, path);
}
