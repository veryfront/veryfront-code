/**
 * Gives each project its own loaded copy of the npm packages that its pages use.
 *
 * All projects read the same package files. A runtime keeps one loaded module per address,
 * so a resolve hook adds the name of a copy to the address of a package. React and the
 * framework stay one instance. A package that can't be matched to a project fails to load.
 *
 * Off by default, and only for Deno: set `VERYFRONT_SEPARATE_PAGE_PACKAGES=1`.
 *
 * @module modules/package-copies
 */

import * as nodeModule from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IMPORT_RESOLUTION_ERROR } from "#veryfront/errors";
import { FRAMEWORK_SRC_DIR } from "#veryfront/platform/compat/framework-source-resolver.ts";
import { getHostEnv } from "#veryfront/platform/compat/process/env.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { extractSourceUrl } from "#veryfront/transforms/esm/source-url-embed.ts";
import { getHttpBundleCacheDir, getMdxEsmCacheDir } from "#veryfront/utils/cache-dir.ts";
import { cacheNamespaceSegment } from "#veryfront/utils/hash-utils.ts";

interface ResolveResult {
  url: string;
}
type Resolve = (
  specifier: string,
  context: { parentURL?: string },
  next: (specifier: string, context: unknown) => ResolveResult,
) => ResolveResult;

const COPY = "copy";
const BUNDLE_NAME = /^http-[a-f0-9]+\.mjs$/;
/** Addresses of the React packages on the package host, with or without a build version. */
const REACT_PATH = /^\/(?:v\d+\/|stable\/)?(?:react|react-dom|scheduler)(?:@[^/]+)?(?:\/|$)/;

/** Names of copies by project folder. The names are random and stay in this process. */
const folders = new Map<string, string>();
const names = new Map<string, string>();
const reactFiles = new Map<string, boolean>();
let bundles: string | undefined;
let modules: string | undefined;
let framework: string | undefined;

function toFolderAddress(path: string): string {
  return `${pathToFileURL(path).href}/`;
}

function fail(detail: string): never {
  throw IMPORT_RESOLUTION_ERROR.create({ detail });
}

function isReactFile(address: string): boolean {
  const known = reactFiles.get(address);
  if (known !== undefined) return known;
  const source = extractSourceUrl(readFileSync(fileURLToPath(address), "utf8"));
  if (!source || !URL.canParse(source)) {
    return fail("A package file doesn't say where it comes from, so it can't be loaded");
  }
  const isReact = REACT_PATH.test(new URL(source).pathname);
  reactFiles.set(address, isReact);
  return isReact;
}

/** The copy that a module of this parent gets, or undefined for the framework's own. */
function getCopyFor(parentAddress: string | undefined): string | undefined {
  if (!parentAddress || !URL.canParse(parentAddress)) {
    return fail("A package was loaded without a module that belongs to a project");
  }
  const parent = new URL(parentAddress);
  const copy = parent.searchParams.get(COPY);
  parent.search = "";
  parent.hash = "";
  const address = parent.href;
  // Only React and the framework load package files without a copy.
  if (address.startsWith(bundles!)) return copy ?? undefined;
  if (address.startsWith(framework!) || address.startsWith(`${modules}framework/`)) {
    return undefined;
  }
  if (address.startsWith(modules!)) {
    const segments = address.slice(modules!.length).split("/");
    // The component loader's folders are below one for the framework version.
    const name = folders.get(segments.slice(0, 2).join("/")) ??
      folders.get(segments.slice(1, 3).join("/"));
    if (name) return name;
  }
  return fail("A package was loaded by a module that belongs to no known project");
}

const resolve: Resolve = (specifier, context, next) => {
  const result = next(specifier, context);
  if (!result.url.startsWith(bundles!)) return result;
  const url = new URL(result.url);
  url.search = "";
  if (!BUNDLE_NAME.test(url.href.slice(bundles!.length)) || isReactFile(url.href)) return result;
  const copy = getCopyFor(context.parentURL);
  if (copy === undefined) return result;
  url.searchParams.set(COPY, copy);
  return { ...result, url: url.href };
};

export function arePackagesSeparate(): boolean {
  return isDeno && getHostEnv("VERYFRONT_SEPARATE_PAGE_PACKAGES") === "1";
}

function installHook(): void {
  if (bundles !== undefined) return;
  const { registerHooks } = nodeModule as { registerHooks?: (hooks: { resolve: Resolve }) => void };
  if (!registerHooks) return fail("This runtime can't separate the packages of projects");
  modules = toFolderAddress(getMdxEsmCacheDir());
  framework = toFolderAddress(FRAMEWORK_SRC_DIR);
  bundles = toFolderAddress(getHttpBundleCacheDir());
  registerHooks({ resolve });
}

/**
 * Says which copy of packages the modules of a content source get. `group` names what
 * shares a copy: a project, its variables, and whether it is published.
 */
export function setPackageCopy(projectId: string, sourceId: string, group: string): void {
  installHook();
  let name = names.get(group);
  if (!name) {
    name = crypto.randomUUID();
    names.set(group, name);
  }
  // The folders of the page loader and of the component loader.
  folders.set(toFolderKey(encodeURIComponent, projectId, sourceId), name);
  folders.set(toFolderKey(cacheNamespaceSegment, projectId, sourceId), name);
}

function toFolderKey(encode: (value: string) => string, ...parts: string[]): string {
  // The same escaping as in a module address.
  return parts.map((part) => pathToFileURL(`/${encode(part)}`).href.slice("file:///".length))
    .join("/");
}
