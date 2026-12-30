/**
 * Gives each project its own loaded copy of the npm packages that its pages use.
 *
 * All projects read the same package files. A runtime keeps one loaded module per address,
 * so hooks give the packages of a project addresses in a folder of their own. The folder
 * doesn't exist: its files are read from the shared one. React and the framework stay one
 * instance. A package that can't be matched to a project fails to load.
 *
 * Packages that the runtime loads itself (`npm:` imports of server packages) stay shared.
 * The log names each of them once.
 *
 * Off by default, and only for Deno: set `VERYFRONT_SEPARATE_PAGE_PACKAGES=1`.
 *
 * @module modules/package-copies
 */

import * as nodeModule from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname } from "#veryfront/compat/path";
import { IMPORT_RESOLUTION_ERROR } from "#veryfront/errors";
import { FRAMEWORK_SRC_DIR } from "#veryfront/platform/compat/framework-source-resolver.ts";
import { getHostEnv } from "#veryfront/platform/compat/process/env.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { isEsmShUrl } from "#veryfront/transforms/shared/esm-sh-specifier.ts";
import { extractSourceUrl } from "#veryfront/transforms/esm/source-url-embed.ts";
import { getHttpBundleCacheDir, getMdxEsmCacheDir } from "#veryfront/utils/cache-dir.ts";
import { rendererLogger } from "#veryfront/utils";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { cacheNamespaceSegment } from "#veryfront/utils/hash-utils.ts";

interface Hooks {
  resolve(
    specifier: string,
    context: { parentURL?: string },
    next: (specifier: string, context: unknown) => { url: string },
  ): { url: string };
  load(
    address: string,
    context: unknown,
    next: (address: string, context: unknown) => unknown,
  ): unknown;
}

const logger = rendererLogger.component("package-copies");
const BUNDLE_NAME = /^http-[a-f0-9]+\.mjs$/;
/** Addresses of the React packages on the package host, with or without a build version. */
const REACT_PATH = /^\/(?:v\d+\/|stable\/)?(?:react|react-dom|scheduler)(?:@[^/]+)?(?:\/|$)/;

/** Names of copies by module folder and by group. They are random and stay in this process. */
const folders = new Map<string, string>();
const names = new Map<string, string>();
const reactFiles = new Map<string, boolean>();
/** The copies that have loaded a package. The runtime keeps them until the server stops. */
const loaded = new Set<string>();
/** Packages that projects share, because the runtime loads them itself. */
const shared = new Set<string>();
let installed = false;
let bundles: string | undefined;
let modules: string | undefined;
let framework: string | undefined;
/** Around the name of a copy in an address. */
let copyStart: string | undefined;
let copyEnd: string | undefined;

function toFolderAddress(path: string): string {
  return `${pathToFileURL(path).href}/`;
}

function fail(detail: string): never {
  throw IMPORT_RESOLUTION_ERROR.create({ detail });
}

/** The package file that an address names, and the copy it is in. */
function parsePackage(address: string): { file: string; copy?: string } | undefined {
  const plain = address.replace(/[?#].*$/, "");
  if (plain.startsWith(bundles!)) {
    const file = plain.slice(bundles!.length);
    return BUNDLE_NAME.test(file) ? { file } : undefined;
  }
  if (!plain.startsWith(copyStart!)) return undefined;
  const [copy, file] = plain.slice(copyStart!.length).split(copyEnd!);
  if (!copy || !file || !BUNDLE_NAME.test(file)) return undefined;
  return { file, copy };
}

function readPackage(file: string): string | undefined {
  try {
    return readFileSync(fileURLToPath(bundles! + file), "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Whether a file belongs to React, or undefined for one that doesn't exist. */
function isReactFile(file: string): boolean | undefined {
  const known = reactFiles.get(file);
  if (known !== undefined) return known;
  const code = readPackage(file);
  if (code === undefined) return undefined;
  const source = extractSourceUrl(code);
  if (!source || !URL.canParse(source)) {
    return fail("A package file doesn't say where it comes from, so it can't be loaded");
  }
  const isReact = isEsmShUrl(source) && REACT_PATH.test(new URL(source).pathname);
  reactFiles.set(file, isReact);
  return isReact;
}

/** Logs the number of copies in this server, for no project in particular. */
function countCopy(copy: string): void {
  if (loaded.has(copy)) return;
  loaded.add(copy);
  runOutsideRequests(() => logger.info("Package copies in this server", { copies: loaded.size }));
}

/** Logs the name of a package that a project's module loads from the runtime's own packages. */
function nameShared(address: string, parentAddress: string | undefined): void {
  const name = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(address)?.[1];
  if (!name || shared.has(name)) return;
  if (!parentAddress?.startsWith(modules!) && !parentAddress?.startsWith(copyStart!)) return;
  if (parentAddress.startsWith(`${modules}framework/`)) return;
  shared.add(name);
  runOutsideRequests(() =>
    logger.warn("A server package is shared by all projects", { package: name })
  );
}

/** The copy that a module of this parent gets, or undefined for the framework's own. */
function getCopyFor(parentAddress: string | undefined): string | undefined {
  if (!parentAddress) return fail("A package was loaded without a module that names a project");
  const parent = parsePackage(parentAddress);
  // Only React and the framework load package files that are in no copy.
  if (parent) return parent.copy;
  if (
    parentAddress.startsWith(framework!) || parentAddress.startsWith(`${modules}framework/`)
  ) return undefined;
  if (parentAddress.startsWith(modules!)) {
    const segments = parentAddress.slice(modules!.length).split("/");
    // The component loader's folders are below one for the framework version.
    const name = folders.get(segments.slice(0, 2).join("/")) ??
      folders.get(segments.slice(1, 3).join("/"));
    if (name) return name;
  }
  return fail("A package was loaded by a module that belongs to no known project");
}

const hooks: Hooks = {
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    const target = parsePackage(result.url);
    if (!target) {
      nameShared(result.url, context.parentURL);
      return result;
    }
    const isReact = isReactFile(target.file);
    // The parent decides, so naming the address of another copy gives the parent's own.
    const copy = isReact ? undefined : getCopyFor(context.parentURL);
    if (copy !== undefined) countCopy(copy);
    if (copy === target.copy) return result;
    return {
      ...result,
      url: (copy === undefined ? bundles : copyStart! + copy + copyEnd!) + target.file,
    };
  },
  load(address, context, next) {
    const target = parsePackage(address);
    const source = target?.copy && readPackage(target.file);
    // A missing file gives the runtime's own error.
    if (!source) return next(address, context);
    return { format: "module", source, shortCircuit: true };
  },
};

export function arePackagesSeparate(): boolean {
  return isDeno && getHostEnv("VERYFRONT_SEPARATE_PAGE_PACKAGES") === "1";
}

function installHooks(): void {
  if (installed) return;
  const { registerHooks } = nodeModule as { registerHooks?: (hooks: Hooks) => void };
  if (!registerHooks) return fail("This runtime can't separate the packages of projects");
  const folder = getHttpBundleCacheDir();
  modules = toFolderAddress(getMdxEsmCacheDir());
  framework = toFolderAddress(FRAMEWORK_SRC_DIR);
  bundles = toFolderAddress(folder);
  copyStart = `${toFolderAddress(dirname(folder))}copy-`;
  copyEnd = bundles.slice(toFolderAddress(dirname(folder)).length - 1);
  registerHooks(hooks);
  installed = true;
}

/**
 * Says which copy of packages the modules of a content source get. `group` names what
 * shares a copy: a project, its variables, and whether it is published.
 */
export function setPackageCopy(projectId: string, sourceId: string, group: string): void {
  installHooks();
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
