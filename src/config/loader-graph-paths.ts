import { basename, dirname, extname, fromFileUrl, join } from "#veryfront/compat/path/index.ts";
import { isPathContainedBy } from "#veryfront/platform/adapters/path-containment.ts";
import { createFileSystem, isNotFoundError, realPath } from "#veryfront/platform/compat/fs.ts";
import { parseBarePackageSpecifier } from "#veryfront/transforms/shared/package-specifier.ts";
import { isConfigSourceModule } from "./loader-module-locations.ts";
import {
  mapForEach,
  mapSet,
  ReflectApply,
  StringPrototypeStartsWith,
  StringPrototypeToLowerCase,
} from "./loader-intrinsics.ts";

export function isConfigDependencyPath(modulePath: string, configDir: string): boolean {
  let current = dirname(modulePath);
  while (isPathContainedBy(current, configDir)) {
    if (isPathContainedBy(configDir, current)) return false;
    const name = ReflectApply(StringPrototypeToLowerCase, basename(current), []) as string;
    if (name === "node_modules") return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

type ConfigFileUrlResolution =
  | { readonly kind: "not-file-url" }
  | { readonly kind: "bundle"; readonly path: string; readonly suffix: string }
  | { readonly kind: "external"; readonly specifier: string };

export async function resolveConfigFileUrl(
  specifier: string,
  configDir: string,
  lexicalConfigDir: string,
): Promise<ConfigFileUrlResolution> {
  if (!(ReflectApply(StringPrototypeStartsWith, specifier, ["file:"]) as boolean)) {
    return { kind: "not-file-url" };
  }
  try {
    const url = new URL(specifier);
    if (url.username || url.password) {
      throw new TypeError("Config file URL imports cannot include credentials");
    }
    const suffix = `${url.search}${url.hash}`;
    const lexicalPath = fromFileUrl(url);
    const modulePath = await realPath(lexicalPath);
    if (
      isPathContainedBy(lexicalPath, lexicalConfigDir) &&
      isConfigDependencyPath(lexicalPath, lexicalConfigDir)
    ) {
      return { kind: "external", specifier };
    }
    if (!isPathContainedBy(modulePath, configDir)) {
      throw new TypeError("Config import resolves outside the project directory");
    }
    if (isConfigDependencyPath(modulePath, configDir)) {
      return { kind: "external", specifier };
    }
    return { kind: "bundle", path: modulePath, suffix };
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError("Config file URL import could not be resolved", { cause: error });
  }
}

function linkedWorkspaceConfigPackageName(specifier: string, resolvedPath: string): string | null {
  if (!isConfigSourceModule(resolvedPath)) return null;
  const parsed = parseBarePackageSpecifier(specifier);
  if (!parsed || parsed.version !== null) return null;
  return parsed.packageName;
}

export async function linkedWorkspaceConfigRoot(
  fs: ReturnType<typeof createFileSystem>,
  specifier: string,
  importer: string,
  resolvedPath: string,
): Promise<string | null> {
  const packageName = linkedWorkspaceConfigPackageName(specifier, resolvedPath);
  if (packageName === null) return null;
  const lstat = fs.lstat?.bind(fs);
  if (!lstat) throw new TypeError("Config package link inspection is unavailable");

  let current = dirname(importer);
  while (true) {
    const packagePath = join(current, "node_modules", packageName);
    try {
      const stat = await lstat(packagePath);
      if (stat.isSymlink) {
        const packageTarget = await realPath(packagePath);
        return isPathContainedBy(resolvedPath, packageTarget) ? packageTarget : null;
      }
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }

    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function containingConfigGraphRoot(
  roots: Map<string, true>,
  path: string,
): string | null {
  let containingRoot: string | null = null;
  mapForEach(roots, (_present, root) => {
    if (containingRoot === null && isPathContainedBy(path, root)) containingRoot = root;
  });
  return containingRoot;
}

export function markCommonJsFallbackConfigModule(modules: Map<string, true>, path: string): void {
  const extension = extname(path);
  if (extension === ".jsx" || extension === ".ts" || extension === ".tsx") {
    mapSet(modules, path, true);
  }
}
