import type { DependencyHashCache } from "#veryfront/cache/dependency-graph.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { createProjectSourceSnapshot } from "#veryfront/routing/api/module-loader/project-source-snapshot.ts";
import { readProjectTypeScriptCompilerOptions } from "#veryfront/routing/api/module-loader/project-typescript-config.ts";
import { scopeToRequestAuthority } from "#veryfront/platform/adapters/fs/veryfront/request-authority.ts";
import { getLoaderFromPath } from "../esm/transform-utils.ts";

// Hosted sources name their version across loads. Local adapters without a
// snapshot retain only the existing per-load graph cache.
const hostedSettings = new WeakMap<object, Map<string, Promise<boolean>>>();
const settings = new WeakMap<DependencyHashCache, {
  adapter: RuntimeAdapter;
  key: string;
  enabled: Promise<boolean>;
}>();
const MAX_SETTINGS_PER_FILESYSTEM = 64;

async function readSetting(projectDir: string, adapter: RuntimeAdapter): Promise<boolean> {
  const snapshot = await createProjectSourceSnapshot(projectDir, adapter);
  const compiler = await readProjectTypeScriptCompilerOptions(projectDir, snapshot, false);
  return compiler.experimentalDecorators === true;
}

async function sourceKey(projectDir: string, adapter: RuntimeAdapter): Promise<string | undefined> {
  try {
    const fs = adapter.fs;
    if (!fs.getSourceSnapshotIdentity || !fs.getSourceSnapshotVersion) return undefined;
    await fs.ensureSourceSnapshotFresh?.("decorator-settings");
    const identity = await fs.getSourceSnapshotIdentity();
    const version = await fs.getSourceSnapshotVersion();
    if (typeof identity !== "string" || typeof version !== "number") return undefined;
    if (
      await fs.getSourceSnapshotIdentity() !== identity ||
      await fs.getSourceSnapshotVersion() !== version
    ) return undefined;
    return scopeToRequestAuthority(JSON.stringify([projectDir, identity, version]));
  } catch {
    // Snapshot metadata is an optimization. A readable config must still decide
    // the setting when a source listing or freshness check is unavailable.
    return undefined;
  }
}

function readHostedSetting(
  projectDir: string,
  adapter: RuntimeAdapter,
  key: string | undefined,
): Promise<boolean> {
  if (key === undefined) return readSetting(projectDir, adapter);
  let cache = hostedSettings.get(adapter.fs);
  if (!cache) {
    cache = new Map();
    hostedSettings.set(adapter.fs, cache);
  }
  const current = cache.get(key);
  if (current !== undefined) return current;
  if (cache.size >= MAX_SETTINGS_PER_FILESYSTEM) cache.delete(cache.keys().next().value!);
  const enabled = readSetting(projectDir, adapter).catch((error) => {
    if (cache.get(key) === enabled) cache.delete(key);
    throw error;
  });
  cache.set(key, enabled);
  return enabled;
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
export async function projectUsesExperimentalDecorators(
  projectDir: string,
  adapter?: RuntimeAdapter,
  graph?: DependencyHashCache,
): Promise<boolean> {
  if (!adapter) return false;
  try {
    // Import discovery, dependency validation and compilation must agree for
    // the life of a graph, even if a Preview edit advances the source generation.
    const key = scopeToRequestAuthority(projectDir);
    const current = graph && settings.get(graph);
    if (current && current.adapter === adapter && current.key === key) {
      return await current.enabled;
    }
    // Store the promise before awaiting metadata so concurrent graph readers
    // also use the same setting.
    const enabled = sourceKey(projectDir, adapter).then((hostedKey) =>
      readHostedSetting(projectDir, adapter, hostedKey)
    );
    const entry = { adapter, key, enabled };
    if (graph) settings.set(graph, entry);
    try {
      return await enabled;
    } catch (error) {
      // A genuine missing root config resolves successfully to false. Failed
      // reads must remain retryable, including within the same load graph.
      if (graph && settings.get(graph) === entry) settings.delete(graph);
      throw error;
    }
  } catch {
    // Preserve optional discovery's fallback without caching an unreadable file.
    return false;
  }
}
