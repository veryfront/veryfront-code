import { createFileSystem } from "#veryfront/platform/compat/fs.ts";
import { resolveFrameworkSourcePath } from "#veryfront/platform/compat/framework-source-resolver.ts";

type FrameworkSourceContent = Awaited<ReturnType<ReturnType<typeof createFileSystem>["readFile"]>>;

/** Resolved paths and source bytes for the legacy framework context and router providers. */
export interface FrameworkProviderSources {
  contextModuleInfo: { path: string };
  routerModuleInfo: { path: string };
  contextSource: FrameworkSourceContent;
  routerSource: FrameworkSourceContent;
}

/** Resolve and read the framework context and router provider sources from disk. */
export async function readFrameworkProviderSources(): Promise<FrameworkProviderSources> {
  const fs = createFileSystem();
  const [contextModuleInfo, routerModuleInfo] = await Promise.all([
    resolveFrameworkSourcePath("react/context"),
    resolveFrameworkSourcePath("react/router"),
  ]);

  if (!contextModuleInfo?.path || !routerModuleInfo?.path) {
    throw new Error("Failed to resolve framework context or router source modules");
  }

  const [contextSource, routerSource] = await Promise.all([
    fs.readFile(contextModuleInfo.path),
    fs.readFile(routerModuleInfo.path),
  ]);
  return { contextModuleInfo, routerModuleInfo, contextSource, routerSource };
}

/**
 * Share one in-flight or successful read across callers. A rejected read is
 * not kept, so the next caller retries.
 */
export function memoizeFrameworkProviderSources(
  read: () => Promise<FrameworkProviderSources>,
): () => Promise<FrameworkProviderSources> {
  let cached: Promise<FrameworkProviderSources> | undefined;
  return () => {
    if (cached !== undefined) return cached;
    const pending = read();
    cached = pending;
    pending.catch(() => {
      if (cached === pending) cached = undefined;
    });
    return pending;
  };
}

/**
 * Framework sources come from process-constant lookup directories and cannot
 * change while a production process serves requests. Reading them once avoids
 * probing every extension candidate (mostly NotFound misses) on each request.
 * Development keeps calling `readFrameworkProviderSources` for live edits.
 */
export const readProductionFrameworkProviderSources = memoizeFrameworkProviderSources(
  readFrameworkProviderSources,
);
