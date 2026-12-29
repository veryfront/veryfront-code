import type { DependencyHashCache } from "#veryfront/cache/dependency-graph.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createProjectSourceSnapshot } from "#veryfront/routing/api/module-loader/project-source-snapshot.ts";
import { readProjectTypeScriptCompilerOptions } from "#veryfront/routing/api/module-loader/project-typescript-config.ts";
import { getLoaderFromPath } from "../esm/transform-utils.ts";

// Import discovery, cached dependency validation and compilation must agree
// within one SSR load. A new load gets a fresh graph, even in the same preview.
const settings = new WeakMap<DependencyHashCache, {
  adapter: RuntimeAdapter;
  projectDir: string;
  enabled: Promise<boolean>;
}>();

async function readSetting(projectDir: string, adapter: RuntimeAdapter): Promise<boolean> {
  try {
    const snapshot = await createProjectSourceSnapshot(projectDir, adapter);
    const compiler = await readProjectTypeScriptCompilerOptions(projectDir, snapshot, false);
    return compiler.experimentalDecorators === true;
  } catch {
    // Match optional config discovery in the default data bundler. An unreadable
    // config cannot opt a project into legacy decorator semantics.
    return false;
  }
}

export function usesExperimentalDecorators(
  source: string,
  filePath: string,
  projectDir: string,
  adapter?: RuntimeAdapter,
  graph?: DependencyHashCache,
): boolean | Promise<boolean> {
  // A synthetic cross-project module belongs to the provider, so its
  // decorators must not be interpreted using the consuming project's config.
  if (!adapter || !source.includes("@") || filePath.startsWith("cross-project/")) return false;
  const loader = getLoaderFromPath(filePath);
  if (loader !== "ts" && loader !== "tsx") return false;
  return projectUsesExperimentalDecorators(projectDir, adapter, graph);
}

// Importers and outer caches must share the project's variant even when their
// own source has no decorators: dependency outputs can still change semantics.
export function projectUsesExperimentalDecorators(
  projectDir: string,
  adapter?: RuntimeAdapter,
  graph?: DependencyHashCache,
): boolean | Promise<boolean> {
  if (!adapter) return false;
  const current = graph && settings.get(graph);
  if (current && current.adapter === adapter && current.projectDir === projectDir) {
    return current.enabled;
  }
  const enabled = readSetting(projectDir, adapter);
  if (graph) settings.set(graph, { adapter, projectDir, enabled });
  return enabled;
}
