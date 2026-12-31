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
import { isWithinDirectory } from "#veryfront/utils/path-utils.ts";
import { isRouteGroup } from "#veryfront/utils/route-path-utils.ts";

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
}

const PAGE_EXTENSION = /\.(?:mdx|md|tsx|jsx|ts|js)$/i;
const DECLARATION_FILE = /\.d\.tsx?$/i;
/** More folders and files than this and the listing fails instead of ending early. */
const MAX_ENTRIES = 20_000;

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
  const { projectDir, config } = input;
  const appRoot = join(projectDir, config?.directories?.app ?? "app");
  const pagesRoot = join(projectDir, config?.directories?.pages ?? "pages");
  const pages: ProjectPageFile[] = [];
  const budget = { left: MAX_ENTRIES };

  if (config?.router !== "pages") {
    for (const path of await listFiles(input, appRoot, isAppFolder, budget)) {
      const segments = relative(appRoot, path).split(/[\\/]/);
      const name = segments.pop()!;
      if (name.replace(PAGE_EXTENSION, "") !== "page") continue;
      const slug = segments.filter((segment) => !isRouteGroup(segment)).join("/");
      pages.push({ path, slug });
    }
  }
  if (config?.router !== "app") {
    for (const path of await listFiles(input, pagesRoot, isPagesFolder, budget)) {
      const file = relative(pagesRoot, path).replaceAll("\\", "/");
      const stem = file.replace(PAGE_EXTENSION, "");
      const name = stem.split("/").pop()!;
      if (file.startsWith("api/") || name.toLowerCase() === "layout") continue;
      pages.push({ path, slug: stem.replace(/(?:^|\/)index$/, "") });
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
  { adapter, projectDir, signal }: ProjectPageFilesInput,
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
    signal?.throwIfAborted();
    try {
      if (folder === root) await assertInProject(adapter, projectDir, root);
      for await (const entry of adapter.fs.readDir(folder)) add(join(folder, entry.name), entry);
    } catch (error) {
      // Only the route folder itself may be missing.
      if (folder === root && isCanonicalNotFoundError(error)) return [];
      throw error;
    }
  }
  return files;
}

/** A configured folder, or a link in its place, may lead out of the project. */
async function assertInProject(
  { fs }: RuntimeAdapter,
  projectDir: string,
  root: string,
): Promise<void> {
  const isInside = isWithinDirectory(projectDir, root) &&
    (!fs.realPath || isWithinDirectory(await fs.realPath(projectDir), await fs.realPath(root)));
  if (!isInside) throw new RangeError("The route folder is not inside the project");
}

function isPageFile(name: string): boolean {
  return PAGE_EXTENSION.test(name) && !DECLARATION_FILE.test(name) && !isTestPageFile(name) &&
    !isPrivateRouteFolder(name);
}
