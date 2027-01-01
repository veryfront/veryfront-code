/**
 * Which files a release sends for an address that names them, when its pages list only
 * their own files and load them by hash.
 *
 * @module modules/server/module-address
 */

import { releaseAssetUrl } from "#veryfront/release-assets/constants.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
import { isPageFileListsEnabled } from "#veryfront/release-assets/page-file-lists-setting.ts";
import { extractDependencyPinningPathKey } from "#veryfront/transforms/import-rewriter/url-builder.ts";
import { replaceSpecifiers } from "#veryfront/transforms/esm/lexer.ts";
import { serverLogger } from "#veryfront/utils";
import type { BrowserModules } from "./browser-modules.ts";
import {
  type BrowserModuleScope,
  getBrowserModules,
  getReleaseManifestForPage,
} from "./project-browser-modules.ts";

const logger = serverLogger.component("module-address");

/** How a release answers for the address of a file, and the file's hashes if it names it. */
export type ModuleAddress =
  | { access: "open" | "closed" }
  | { access: "named"; useHashes: (code: string, address: URL) => Promise<string> };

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
  if (!manifest?.links) return { access: "open" };
  const collected = await getBrowserModules(scope);
  if (!Object.hasOwn(manifest.modules, path)) {
    // Files that only the server loads have no asset either.
    if (collected && !collected.paths.has(path)) return { access: "closed" };
    logger.info("Sent a file by its address because the release has no asset for it", {
      projectId: scope.projectId,
      releaseId: scope.releaseId,
      path,
    });
    return { access: "open" };
  }
  if (!collected?.addressed.has(path)) return { access: "closed" };
  return { access: "named", useHashes: createHashRewriter(manifest, collected) };
}

/** Lets code that is sent by its address import other files by hash. */
function createHashRewriter(
  manifest: ReleaseAssetManifest,
  modules: BrowserModules,
): (code: string, address: URL) => Promise<string> {
  return (code, address) =>
    replaceSpecifiers(code, (specifier) => {
      if (!/^(?:\.{0,2}\/|https?:)/.test(specifier)) return null;
      const url = URL.parse(specifier, address);
      if (url?.origin !== address.origin || !url.pathname.startsWith("/_vf_modules/")) return null;
      const file = modules.findFile(extractDependencyPinningPathKey(url.pathname).pathname);
      const asset = file !== undefined && Object.hasOwn(manifest.modules, file)
        ? manifest.modules[file]
        : undefined;
      return asset ? releaseAssetUrl(asset.contentHash, "js") : null;
    });
}

/** The rewriter for other code that the release sends by an address, such as a snippet. */
export async function getHashRewriter(
  scope: BrowserModuleScope,
): Promise<((code: string, address: URL) => Promise<string>) | null> {
  if (!scope.releaseId || !isPageFileListsEnabled(scope.projectId)) return null;
  const manifest = await getReleaseManifestForPage(scope.releaseId, scope);
  const modules = manifest?.links ? await getBrowserModules(scope) : null;
  return manifest && modules ? createHashRewriter(manifest, modules) : null;
}

/** Tells which files pages load by their address. Null when that is all of them. */
export async function findUnlistedFiles(
  scope: BrowserModuleScope,
): Promise<((path: string) => boolean) | null> {
  if (!scope.releaseId || !isPageFileListsEnabled(scope.projectId)) return null;
  const manifest = await getReleaseManifestForPage(scope.releaseId, scope);
  return manifest?.links ? (path) => !Object.hasOwn(manifest.modules, path) : null;
}
