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

/** The folders that links in a "node_modules" folder lead to. */
async function linkedPackages(fs: LocalFileSystem, modules: string): Promise<string[]> {
  const targets: string[] = [];
  const visit = async (folder: string, isScope: boolean) => {
    try {
      for await (const entry of fs.readDir(folder)) {
        const path = join(folder, entry.name);
        if (entry.isSymlink) targets.push(await realPath(path).catch(() => ""));
        else if (!isScope && entry.name.startsWith("@")) await visit(path, true);
      }
    } catch {
      // There are no installed packages here.
    }
  };
  await visit(modules, false);
  return targets.filter((target) => target !== "");
}

/**
 * The folders that a build of a project on this computer reads: the project, the workspace it
 * is part of, and its installed packages. Only for a project whose own files are on disk.
 */
export async function projectFolders(projectDir: string): Promise<string[]> {
  const fs = createFileSystem();
  const project = resolve(projectDir);
  const real = await realPath(project).catch(() => project);
  const parents = [...new Set([...parentsOf(project), ...parentsOf(real)])];
  const folders = [project, real];
  for (const parent of parentsOf(real)) {
    if (await isWorkspace(fs, parent)) folders.push(parent);
  }
  const pending = parents.map((parent) => join(parent, "node_modules"));
  const scanned = new Set<string>();
  for (let modules = pending.shift(); modules !== undefined; modules = pending.shift()) {
    if (scanned.has(modules)) continue;
    scanned.add(modules);
    if (!await fs.exists(modules)) continue;
    folders.push(await realPath(modules));
    for (const target of await linkedPackages(fs, modules)) {
      if (folders.some((folder) => isPathContainedBy(target, folder))) continue;
      if (!await fs.exists(join(target, "package.json"))) continue;
      folders.push(target);
      // A linked package has its own packages, or lies beside them in a shared store.
      const beside = parentsOf(target).find((parent) => basename(parent) === "node_modules");
      pending.push(beside ?? join(target, "node_modules"));
    }
  }
  return [...new Set(folders)];
}
