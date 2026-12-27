import type { RuntimeAdapter } from "#veryfront/platform";
import { detectPlatform } from "#veryfront/platform/core-platform.ts";
import * as pathHelper from "#veryfront/compat/path";
import { assertProjectModulesRunHere } from "./host-evaluation.ts";
import { importModule } from "./transpiler.ts";
// Loaded before any project module so its snapshot holds the built-ins project code cannot have
// replaced yet (docs/adr/schema-validation-intrinsics.md).
import "#veryfront/schemas/pristine-intrinsics.ts";

interface ImportDiscoveryModuleOptions {
  adapter: RuntimeAdapter;
  projectDir?: string;
  /** Explicit host-owned capability for a trusted local or dedicated runtime. */
  allowHostProjectCodeExecution?: boolean;
}

function normalizeModulePath(filePath: string): string {
  return filePath.startsWith("file://") ? filePath : `file://${filePath}`;
}

function resolveModulePath(filePath: string, projectDir?: string): string {
  if (filePath.startsWith("file://")) return filePath;
  if (pathHelper.isAbsolute(filePath)) return normalizeModulePath(filePath);
  if (!projectDir || projectDir === "." || projectDir === "") {
    return normalizeModulePath(`/${filePath.replace(/^\/+/, "")}`);
  }

  return normalizeModulePath(pathHelper.join(projectDir, filePath));
}

export async function importDiscoveryModule(
  filePath: string,
  options: ImportDiscoveryModuleOptions,
): Promise<Record<string, unknown>> {
  assertProjectModulesRunHere("This module");
  const module = await importModule(resolveModulePath(filePath, options.projectDir), {
    platform: detectPlatform(),
    fsAdapter: options.adapter.fs,
    baseDir: options.projectDir || ".",
    allowHostProjectCodeExecution: options.allowHostProjectCodeExecution,
  });

  return module as Record<string, unknown>;
}
