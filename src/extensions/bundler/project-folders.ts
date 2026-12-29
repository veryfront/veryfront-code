import { basename, dirname, join, resolve } from "#veryfront/compat/path/index.ts";
import { createFileSystem, realPath } from "#veryfront/platform/compat/fs.ts";
import { parseExtensionManifest } from "#veryfront/extensions/manifest-reader.ts";
import { isPathContainedBy } from "#veryfront/platform/adapters/path-containment.ts";

type LocalFileSystem = ReturnType<typeof createFileSystem>;

function parentsOf(folder: string): string[] {
  const parents: string[] = [];
  for (let current = folder;; current = dirname(current)) {
    parents.push(current);
    if (dirname(current) === current) return parents;
  }
}

async function isWorkspace(fs: LocalFileSystem, folder: string): Promise<boolean> {
  if (await fs.exists(join(folder, "pnpm-workspace.yaml"))) return true;
  for (const file of ["package.json", "deno.json", "deno.jsonc"]) {
    const text = await fs.readTextFile(join(folder, file)).catch(() => "");
    try {
      const settings = parseExtensionManifest<object>(text, "jsonc", file);
      if (Object.hasOwn(settings, file === "package.json" ? "workspaces" : "workspace")) {
        return true;
      }
    } catch {
      // Missing, or not a file that describes a workspace.
    }
  }
  return false;
}

async function entriesOf(fs: LocalFileSystem, folder: string) {
  try {
    return await Array.fromAsync(fs.readDir(folder));
  } catch {
    return []; // There are no installed packages here.
  }
}

/** The folders that links in a "node_modules" folder lead to. */
async function linkedPackages(fs: LocalFileSystem, modules: string): Promise<string[]> {
  const links: string[] = [];
  for (const entry of await entriesOf(fs, modules)) {
    const path = join(modules, entry.name);
    if (entry.isSymlink) links.push(path);
    else if (entry.name.startsWith("@")) {
      const scoped = await entriesOf(fs, path);
      links.push(...scoped.filter((it) => it.isSymlink).map((it) => join(path, it.name)));
    }
  }
  const targets = await Promise.all(links.map((link) => realPath(link).catch(() => "")));
  return targets.filter((target) => target !== "");
}

/** The installed packages of some folders, and the packages they link to. */
async function installedPackages(fs: LocalFileSystem, parents: string[]): Promise<string[]> {
  const folders: string[] = [];
  const pending = parents.map((parent) => join(parent, "node_modules"));
  const scanned = new Set<string>();
  for (let modules = pending.shift(); modules !== undefined; modules = pending.shift()) {
    if (scanned.has(modules) || !await fs.exists(modules)) continue;
    scanned.add(modules);
    folders.push(await realPath(modules));
    for (const target of await linkedPackages(fs, modules)) {
      const isKnown = folders.some((folder) => isPathContainedBy(target, folder));
      if (isKnown || !await fs.exists(join(target, "package.json"))) continue;
      folders.push(target);
      // A linked package has its own packages, or lies beside them in a shared store.
      const beside = parentsOf(target).find((parent) => basename(parent) === "node_modules");
      pending.push(beside ?? join(target, "node_modules"));
    }
  }
  return folders;
}

/**
 * The folders that a build of a project on this computer reads: the project, the workspace it
 * is part of, and its installed packages. Only for a project whose own files are on disk.
 */
export async function projectFolders(projectDir: string): Promise<string[]> {
  const fs = createFileSystem();
  const project = resolve(projectDir);
  const real = await realPath(project).catch(() => project);
  const folders = [project, real];
  for (const parent of parentsOf(real)) {
    if (await isWorkspace(fs, parent)) folders.push(parent);
  }
  const parents = [...new Set([...parentsOf(project), ...parentsOf(real)])];
  folders.push(...await installedPackages(fs, parents));
  return [...new Set(folders)];
}
