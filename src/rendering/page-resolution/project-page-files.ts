/**
 * Lists every page file of a project, for work that must cover pages nobody
 * has visited yet.
 *
 * @module rendering/page-resolution/project-page-files
 */

import type { VeryfrontConfig } from "#veryfront/config";
import { join, relative } from "#veryfront/compat/path/index.ts";
import type { DirEntry, RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { isCanonicalNotFoundError } from "#veryfront/platform/compat/not-found-error.ts";
import { isPrivateRouteFolder, isTestPageFile } from "#veryfront/release-assets/route-path.ts";
import { compareStrings } from "#veryfront/utils/compare.ts";
import { isRouteGroup } from "#veryfront/utils/route-path-utils.ts";
import { assertInProject } from "./project-containment.ts";

export interface ProjectPageFile {
  /** The file, below the project folder the listing was asked for. */
  readonly path: string;
  /**
   * Resolves to this file. Parameters keep the name of their folder or file,
   * such as `blog/[slug]`. Empty for the home page.
   */
  readonly slug: string;
}

export interface ProjectPageFilesInput {
  projectDir: string;
  adapter: RuntimeAdapter;
  config: Pick<VeryfrontConfig, "directories" | "router"> | undefined;
  signal?: AbortSignal;
  /** Called between folders and every so many entries, so that other work can go first. */
  giveWay?: () => Promise<void>;
}

const PAGE_EXTENSION = /\.(?:mdx|md|tsx|jsx|ts|js)$/i;
const DECLARATION_FILE = /\.d\.tsx?$/i;
/** More folders and files than this and the listing fails instead of ending early. */
const MAX_ENTRIES = 20_000;
/** How many entries of a folder are read in one go. */
const ENTRIES_PER_TURN = 200;

interface RouteFolder {
  readonly root: string;
  isRouteFolder(name: string): boolean;
  /** The slug of a file below the folder, or `undefined` when it is no page. */
  slugOf(file: string): string | undefined;
}

function routeFolders({ projectDir, config }: ProjectPageFilesInput): RouteFolder[] {
  const app: RouteFolder = {
    root: join(projectDir, config?.directories?.app ?? "app"),
    isRouteFolder: isAppFolder,
    slugOf(file) {
      const segments = file.split("/");
      const name = segments.pop()!;
      if (name.replace(PAGE_EXTENSION, "") !== "page") return undefined;
      return segments.filter((segment) => !isRouteGroup(segment)).join("/");
    },
  };
  const pages: RouteFolder = {
    root: join(projectDir, config?.directories?.pages ?? "pages"),
    isRouteFolder: isPagesFolder,
    slugOf(file) {
      const stem = file.replace(PAGE_EXTENSION, "");
      const name = stem.split("/").pop()!;
      if (file.startsWith("api/") || name.toLowerCase() === "layout") return undefined;
      return stem.replace(/(?:^|\/)index$/, "");
    },
  };
  return [
    ...(config?.router === "pages" ? [] : [app]),
    ...(config?.router === "app" ? [] : [pages]),
  ];
}

function fileBelow(root: string, path: string): string {
  return relative(root, path).replaceAll("\\", "/");
}

/** Whether one of the folders below `root` is a link, which the listing doesn't follow. */
async function hasLinkedFolder(
  { fs }: RuntimeAdapter,
  root: string,
  folders: string[],
): Promise<boolean> {
  if (!fs.realPath || folders.length === 0) return false;
  const folder = await fs.realPath(join(root, ...folders));
  const expected = join(await fs.realPath(root), ...folders);
  return folder.replaceAll("\\", "/") !== expected.replaceAll("\\", "/");
}

/**
 * What {@link listProjectPageFiles} lists for the file at `path`, which has to
 * exist, without reading any folder. Empty when the listing leaves the file out.
 */
export async function findProjectPageFile(
  input: ProjectPageFilesInput,
  path: string,
): Promise<ProjectPageFile[]> {
  const pages: ProjectPageFile[] = [];
  for (const { root, isRouteFolder, slugOf } of routeFolders(input)) {
    const file = fileBelow(root, path);
    const folders = file.split("/");
    const name = folders.pop()!;
    if (folders[0] === ".." || name === ".." || !folders.every(isRouteFolder)) continue;
    const slug = isPageFile(name) ? slugOf(file) : undefined;
    if (slug === undefined) continue;
    const { adapter, projectDir } = input;
    await assertInProject(adapter, projectDir, root);
    if (!await hasLinkedFolder(adapter, root, folders)) pages.push({ path, slug });
  }
  return pages;
}

/**
 * The page files of both routers, in a stable order. A folder that cannot be
 * read or a project that is too large fails the listing: a partial list would
 * look like a complete one.
 *
 * Some other files also answer an address, such as a helper next to the pages.
 * They are left out, so a page that is missing here is not proven to be fine.
 * A listed file can also turn out not to be a page when its slug is resolved.
 */
export async function listProjectPageFiles(
  input: ProjectPageFilesInput,
): Promise<ProjectPageFile[]> {
  const pages: ProjectPageFile[] = [];
  const budget = { left: MAX_ENTRIES };
  for (const { root, isRouteFolder, slugOf } of routeFolders(input)) {
    for (const path of await listFiles(input, root, isRouteFolder, budget)) {
      const slug = slugOf(fileBelow(root, path));
      if (slug !== undefined) pages.push({ path, slug });
    }
  }
  return pages.sort((a, b) => compareStrings(a.path, b.path));
}

/** Slots and private folders hold no page of their own address. */
function isAppFolder(name: string): boolean {
  return !name.startsWith("@") && !isPrivateRouteFolder(name);
}

function isPagesFolder(name: string): boolean {
  return !isPrivateRouteFolder(name);
}

async function listFiles(
  { adapter, projectDir, signal, giveWay }: ProjectPageFilesInput,
  root: string,
  isRouteFolder: (name: string) => boolean,
  budget: { left: number },
): Promise<string[]> {
  const files: string[] = [];
  const folders = [root];
  const add = (path: string, { name, isDirectory }: DirEntry): void => {
    if (--budget.left < 0) throw new RangeError("The project has too many files to list");
    if (isDirectory && isRouteFolder(name)) folders.push(path);
    if (!isDirectory && isPageFile(name)) files.push(path);
  };
  for (const folder of folders) {
    await giveWay?.();
    signal?.throwIfAborted();
    try {
      if (folder === root) await assertInProject(adapter, projectDir, root);
      for await (const entry of adapter.fs.readDir(folder)) {
        add(join(folder, entry.name), entry);
        if (budget.left % ENTRIES_PER_TURN === 0) await giveWay?.();
      }
    } catch (error) {
      // Only the route folder itself may be missing.
      if (folder === root && isCanonicalNotFoundError(error)) return [];
      throw error;
    }
  }
  return files;
}

function isPageFile(name: string): boolean {
  return PAGE_EXTENSION.test(name) && !DECLARATION_FILE.test(name) && !isTestPageFile(name) &&
    !isPrivateRouteFolder(name);
}
