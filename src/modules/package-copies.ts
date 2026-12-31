/**
 * Gives each project its own loaded copy of the packages that its pages use.
 *
 * All projects read the same package files. A runtime keeps one loaded module per address,
 * so a hook gives the packages of a project addresses in a folder of their own, which links
 * to the shared one. The importing module decides on the folder, not the address that it
 * names. Remote and `blob:` modules get a copy by the fragment of their address,
 * and a `data:` module by a file. React and the framework stay one instance.
 * A package that can't be matched to a project fails to load.
 *
 * Native script pages pass their copy to helpers inside the project directory.
 * Helpers outside it have no known project, so they cannot import remote, `blob:` or
 * `data:` modules. Packages that the runtime loads itself (`npm:` imports of server
 * packages) stay shared.
 * The log names each of them once.
 *
 * Off by default, and only for Deno: set `VERYFRONT_SEPARATE_PAGE_PACKAGES=1`.
 *
 * @module modules/package-copies
 */

import nodeModule from "node:module";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { basename, dirname } from "#veryfront/compat/path";
import { IMPORT_RESOLUTION_ERROR } from "#veryfront/errors";
import { FRAMEWORK_SRC_DIR } from "#veryfront/platform/compat/framework-source-resolver.ts";
import { getHostEnv } from "#veryfront/platform/compat/process/env.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { isEsmShUrl } from "#veryfront/transforms/shared/esm-sh-specifier.ts";
import { extractSourceUrl } from "#veryfront/transforms/esm/source-url-embed.ts";
import { getHttpBundleCacheDir, getMdxEsmCacheDir } from "#veryfront/utils/cache-dir.ts";
import { buildTmpDirPath } from "#veryfront/modules/react-loader/ssr-module-loader/tmp-paths.ts";
import { rendererLogger } from "#veryfront/utils";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";

interface Hooks {
  resolve(
    specifier: string,
    context: { parentURL?: string },
    next: (specifier: string, context: unknown) => { url: string },
  ): { url: string };
}

/** A package file, and the copy it is in. */
interface PackageFile {
  file: string;
  copy?: string;
}

/** Native script modules keep their file paths, so only their registered URLs identify a copy. */
interface LocalPage {
  copy: string;
  root: string;
}

/**
 * Whose module loads something: a copy's, everyone's (React, the framework), that of a page
 * whose project isn't known, or one that is no page module.
 */
type Owner = { copy: string } | "everyone" | "unknown" | "other";

const logger = rendererLogger.component("package-copies");
const PACKAGE_FILE = /^http-[a-f0-9]+\.mjs$/;
/** Addresses of the React packages on the package host, with or without a build version. */
const REACT_PATH = /^\/(?:v\d+\/|stable\/)?(?:react|react-dom|scheduler)(?:@[^/]+)?(?:\/|$)/;
const REMOTE = /^https?:/;
const DATA = /^data:([^,]*?)(;\s*base64\s*)?,(.*)$/is;
/** File endings for kinds of modules. The last two types are what `.ts` files can have. */
const TYPE_ENDINGS: Record<string, string> = {
  javascript: "mjs",
  typescript: "mts",
  mp2t: "mts",
  "mpeg-tts": "mts",
};
const COPY_FRAGMENT = /#copy-(\d+)$/;

/**
 * Names of copies by module folder, which the page loader and the component loader choose
 * differently, and by group. They are numbers, so servers with one cache
 * folder use the same links, and none has to be removed.
 */
const folders = new Map<string, string>();
const names = new Map<string, string>();
const reactFiles = new Map<string, boolean>();
/** The copies that have loaded a package. The runtime keeps them until the server stops. */
const loaded = new Set<string>();
/** Files outside the known folders that pages loaded, such as ones that they wrote. */
const pageFiles = new Set<string>();
/** Registered file URLs, including their copy fragments. */
const localPages = new Map<string, LocalPage>();
const blobCopies = new Map<string, string>();
/** Packages that projects share, because the runtime loads them itself. */
const shared = new Set<string>();

/** The folders that the hooks work with. They are set before the hooks are installed. */
const places = { packages: "", copies: "", packageFolder: "", modules: "", framework: "" };
let installed = false;

function fail(detail: string): never {
  throw IMPORT_RESOLUTION_ERROR.create({ detail });
}

function failUnknown(): never {
  return fail("A package was loaded by a module that belongs to no known project");
}

function toFolder(path: string): string {
  const absolute = fileURLToPath(pathToFileURL(path)).replaceAll("\\", "/");
  return absolute.endsWith("/") ? absolute : `${absolute}/`;
}

/** The path of a file address, whichever way the address is escaped. */
function toPath(address: string): string | undefined {
  if (!address.startsWith("file:")) return undefined;
  try {
    // The runtime opens a file by an escaped slash, too, which `fileURLToPath` refuses.
    return fileURLToPath(address.replaceAll(/%2f/gi, "/")).replaceAll("\\", "/");
  } catch {
    // No path can be told, so the address as it is only serves the check for a package.
    return address;
  }
}

/** The copy that a path in the folder of a copy belongs to. */
function getFolderCopy(path: string | undefined): string | undefined {
  if (!path?.startsWith(places.copies)) return undefined;
  return /^\d+(?=\/)/.exec(path.slice(places.copies.length))?.[0];
}

/** Whether a path outside the package folders ends like one of a package file. */
function looksLikePackage(path: string): boolean {
  // A project can have a folder of that name, too.
  if (path.startsWith(places.modules)) return false;
  const [folder, file] = path.toLowerCase().split("/").slice(-2);
  return `/${folder}/` === places.packageFolder.toLowerCase() && PACKAGE_FILE.test(file ?? "");
}

/** The package file that an address names. One that only looks like a package fails. */
function parsePackage(address: string): PackageFile | undefined {
  const path = toPath(address);
  if (!path) return undefined;
  const copy = getFolderCopy(path);
  const folder = copy ? `${places.copies}${copy}${places.packageFolder}` : places.packages;
  if (path.startsWith(folder)) {
    const file = path.slice(folder.length);
    if (PACKAGE_FILE.test(file)) return { file, copy };
  } else if (!looksLikePackage(path)) {
    return undefined;
  }
  return fail("A package file has an unexpected address, so it can't be matched to a project");
}

function readPackage(file: string): string | undefined {
  try {
    return readFileSync(places.packages + file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

function isReactAddress(address: string): boolean {
  return isEsmShUrl(address) && REACT_PATH.test(new URL(address).pathname);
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
  const isReact = isReactAddress(source);
  reactFiles.set(file, isReact);
  return isReact;
}

/** The owner of a file that one of the loaders stored. */
function getModuleOwner(path: string): Owner {
  const segments = path.slice(places.modules.length).split("/");
  const copy = folders.get(segments.slice(0, 3).join("/")) ??
    folders.get(segments.slice(0, 2).join("/"));
  if (copy) return { copy };
  // The framework's files are in this folder itself. A project with that name has folders.
  return segments.length === 2 && segments[0] === "framework" ? "everyone" : "unknown";
}

function getOwner(address: string | undefined): Owner {
  if (!address) return "other";
  const local = localPages.get(address);
  if (local) return local;
  const remote = REMOTE.test(address) && COPY_FRAGMENT.exec(address)?.[1];
  if (remote) return { copy: remote };
  const parent = parsePackage(address);
  // Only React and the framework load package files that are in no copy.
  if (parent) return parent.copy === undefined ? "everyone" : { copy: parent.copy };
  if (address.startsWith("blob:")) {
    const copy = blobCopies.get(address);
    return copy ? { copy } : "unknown";
  }
  const path = toPath(address);
  const folder = getFolderCopy(path);
  if (folder) return { copy: folder };
  if (path?.startsWith(places.modules)) return getModuleOwner(path);
  if (path && pageFiles.has(path)) return "unknown";
  return path?.startsWith(places.framework) ? "everyone" : "other";
}

/** Logs the number of copies in this server, for no project in particular. */
function countCopy(copy: string): void {
  if (loaded.has(copy)) return;
  loaded.add(copy);
  runOutsideRequests(() => logger.info("Package copies in this server", { copies: loaded.size }));
}

/** Deno can load npm packages from either node_modules or its global registry cache. */
function serverPackageName(path: string): string | undefined {
  const marker = "/node_modules/";
  const at = path.lastIndexOf(marker);
  if (at >= 0) return /^((?:@[^/]+\/)?[^/]+)\//.exec(path.slice(at + marker.length))?.[1];
  return /\/npm\/[^/]+\/((?:@[\w.-]+\/)?[\w.-]+)\/\d+\.\d+\.\d+[^/]*\//.exec(path)?.[1];
}

/** Logs the name of a package that a project's module loads from the runtime's own packages. */
function nameShared(name: string): void {
  if (shared.has(name)) return;
  shared.add(name);
  runOutsideRequests(() =>
    logger.warn("A server package is shared by all projects", { package: name })
  );
}

/** The address for a package file. The importing module decides, not the address it names. */
function placePackage(address: string, target: PackageFile, parent: string | undefined): string {
  let copy: string | undefined;
  if (!isReactFile(target.file)) {
    const owner = getOwner(parent);
    if (owner === "other" || owner === "unknown") return failUnknown();
    if (owner !== "everyone") copy = owner.copy;
  }
  if (copy !== undefined) countCopy(copy);
  if (copy === target.copy) return address;
  if (copy !== undefined) linkPackages(copy);
  const folder = copy === undefined
    ? places.packages
    : `${places.copies}${copy}${places.packageFolder}`;
  return pathToFileURL(folder + target.file).href;
}

/** A `data:` module as a file of the copy, because each address with that text is one module. */
function placeData(address: string, copy: string): string {
  const [, type = "", isBase64, body = ""] = DATA.exec(address.split("#")[0]!) ?? [];
  // Each character is one byte here, so files that aren't text stay as they are.
  const bytes = Buffer.from(body).toString("latin1").replace(
    /%([0-9a-f]{2})/gi,
    (_, byte: string) => String.fromCharCode(parseInt(byte, 16)),
  );
  const media = type.split(";")[0]!.toLowerCase();
  const kind = /\b(json|typescript|jsx|tsx|wasm|mp2t|mpeg-tts)\b/.exec(media)?.[1] ?? "javascript";
  const ending = TYPE_ENDINGS[kind] ?? kind;
  const folder = `${places.copies}${copy}/data`;
  const file = `${folder}/${createHash("sha256").update(address).digest("hex")}.${ending}`;
  if (!existsSync(file)) {
    mkdirSync(folder, { recursive: true });
    // Another server can read the file, so it appears complete.
    const draft = `${file}.${crypto.randomUUID()}`;
    writeFileSync(draft, Buffer.from(bytes, isBase64 ? "base64" : "latin1"));
    renameSync(draft, file);
  }
  return pathToFileURL(file).href;
}

function registerLocalFile(address: string, page: LocalPage): string {
  const url = `${address.replace(COPY_FRAGMENT, "")}#copy-${page.copy}`;
  localPages.set(url, page);
  return url;
}

/** Start the native module graph in the same copy as a stored script page. */
export function localScriptAddress(address: string, projectDir: string, folder: string): string {
  const copy = folders.get(getFolderKey(folder));
  if (!copy) return failUnknown();
  return registerLocalFile(address, { copy, root: toFolder(realpathSync(projectDir)) });
}

/** Only native scripts pass their copy to relative files inside the project. */
function placePageFile(address: string, path: string, parent: string | undefined): string {
  if (path.startsWith(places.modules) || path.startsWith(places.framework)) return address;
  const local = parent && localPages.get(parent);
  if (local && existsSync(path) && toFolder(realpathSync(path)).startsWith(local.root)) {
    return registerLocalFile(address, local);
  }
  const owner = getOwner(parent);
  if (owner === "unknown" || typeof owner === "object") {
    if (localPages.has(address)) return failUnknown();
    pageFiles.add(path);
  }
  return address;
}

/** The address for a file that isn't a stored package. */
function placeOther(address: string, parent: string | undefined): string {
  const path = toPath(address);
  const named = getFolderCopy(path);
  if (named) {
    const owner = getOwner(parent);
    if (typeof owner === "object" && owner.copy === named) return address;
    return fail("A module was loaded from the folder of another project's packages");
  }
  const isData = DATA.test(address);
  const isBlob = address.startsWith("blob:");
  const isRemote = isData || isBlob || (REMOTE.test(address) && !isReactAddress(address));
  if (!isRemote) {
    if (!path) return address;
    // A registry cache path can name a package for logging but cannot establish ownership.
    const url = path.includes("/node_modules/") ? address : placePageFile(address, path, parent);
    const name = serverPackageName(path);
    if (name && url === address && typeof getOwner(parent) === "object") nameShared(name);
    return url;
  }
  const owner = getOwner(parent);
  if (owner === "unknown") return failUnknown();
  if (typeof owner === "string") return address;
  countCopy(owner.copy);
  if (isData) return placeData(address, owner.copy);
  const url = `${address.replace(COPY_FRAGMENT, "")}#copy-${owner.copy}`;
  if (isBlob) blobCopies.set(url, owner.copy);
  return url;
}

/**
 * The only hook. A `load` hook would change how the runtime loads other files in the whole
 * process, such as required JSON files, native add-ons and WebAssembly.
 */
const hooks: Hooks = {
  resolve(specifier, context, next) {
    // A late import can come after the cache was cleared.
    const parentCopy = getFolderCopy(toPath(context.parentURL ?? ""));
    if (parentCopy) linkPackages(parentCopy);
    const result = next(specifier, context);
    const target = parsePackage(result.url);
    const url = target
      ? placePackage(result.url, target, context.parentURL)
      : placeOther(result.url, context.parentURL);
    return url === result.url ? result : { ...result, url };
  },
};

let separateInTests: boolean | undefined;

/** Test-only: switches the option on or off here, since test files share the variables. */
export function __setPackagesSeparateForTests(separate: boolean | undefined): void {
  separateInTests = separate;
}

export function arePackagesSeparate(): boolean {
  // Resolution hooks and loaded modules stay active until the process exits.
  return isDeno &&
    (separateInTests ?? (installed || getHostEnv("VERYFRONT_SEPARATE_PAGE_PACKAGES") === "1"));
}

/** Installs the hook once. While that fails, each page fails, too. */
function installHook(): void {
  const folder = getHttpBundleCacheDir();
  if (installed) {
    if (toFolder(folder) === places.packages) return;
    return fail("Packages of projects can only be separated in one cache folder per process");
  }
  const { registerHooks } = nodeModule as { registerHooks?: (hooks: Hooks) => void };
  if (!registerHooks) return fail("This runtime can't separate the packages of projects");
  places.packages = toFolder(folder);
  places.packageFolder = `/${basename(folder)}/`;
  places.copies = `${toFolder(dirname(folder))}copy-`;
  places.modules = toFolder(getMdxEsmCacheDir());
  places.framework = toFolder(FRAMEWORK_SRC_DIR);
  registerHooks(hooks);
  installed = true;
}

function readLink(link: string): string | undefined {
  try {
    return toFolder(readlinkSync(link));
  } catch (error) {
    const { code } = error as { code?: string };
    if (code === "ENOENT") return undefined;
    // Something other than a link.
    if (code === "EINVAL") return "";
    throw error;
  }
}

/** Links the folder of a copy to the shared packages, also after the cache was cleared. */
function linkPackages(copy: string): void {
  const link = `${places.copies}${copy}${places.packageFolder}`.slice(0, -1);
  if (!existsSync(places.packages)) mkdirSync(places.packages, { recursive: true });
  if (readLink(link) === undefined) {
    mkdirSync(dirname(link), { recursive: true });
    try {
      symlinkSync(places.packages.slice(0, -1), link, "junction");
    } catch (error) {
      // Another server can have made the link just now.
      if ((error as { code?: string }).code !== "EEXIST") throw error;
    }
  }
  if (readLink(link) !== places.packages) {
    fail("The folder of a package copy doesn't lead to the packages");
  }
}

/**
 * Says which copy of packages the modules of a content source get. `group` names what
 * shares a copy: a project, its variables, and whether it is published.
 */
export function setPackageCopy(projectId: string, sourceId: string, group: string): void {
  installHook();
  let name = names.get(group);
  if (!name) {
    name = String(names.size + 1);
    names.set(group, name);
  }
  linkPackages(name);
  folders.set(getFolderKey(getOwnModuleFolder(projectId, sourceId)), name);
  folders.set(getFolderKey(buildTmpDirPath(getMdxEsmCacheDir(), projectId, sourceId)), name);
}

/** The part of a module folder's path that tells its content source. */
function getFolderKey(folder: string): string {
  return toFolder(folder).slice(places.modules.length, -1);
}

/** The folder in which the page loader keeps the modules of a content source. */
export function getOwnModuleFolder(projectId: string, sourceId: string): string {
  return `${toFolder(getMdxEsmCacheDir())}${encodeURIComponent(projectId)}/${
    encodeURIComponent(sourceId)
  }`;
}
