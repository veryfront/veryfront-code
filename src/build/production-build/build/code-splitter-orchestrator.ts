import { serverLogger as logger } from "#veryfront/utils";
import { join } from "#veryfront/compat/path/index.ts";
import { type ChunkManifest, createCodeSplitter } from "#veryfront/build/bundler/index.ts";
import type { RouteInfo } from "#veryfront/server/build-types.ts";

import type { VeryfrontConfig } from "#veryfront/config";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { runtime } from "#veryfront/platform/adapters/registry.ts";
import { VeryfrontError } from "#veryfront/errors";
import {
  hasBrowserPageCode,
  isServerRenderedPage,
} from "#veryfront/server/shared/page-module-source.ts";

export interface SplitResult {
  manifest: ChunkManifest | null;
  chunks: number;
}

export async function runCodeSplitting(
  projectDir: string,
  outputDir: string,
  routes: RouteInfo[],
  enableSplitting: boolean,
  dryRun: boolean,
  project?: { adapter: RuntimeAdapter; config: VeryfrontConfig },
): Promise<SplitResult> {
  if (!enableSplitting || dryRun || routes.length === 0) {
    return { manifest: null, chunks: 0 };
  }

  const pageProject = {
    projectDir,
    adapter: project?.adapter ?? await runtime.get(),
    config: project?.config ?? {},
  };
  const browserRoutes: RouteInfo[] = [];
  for (const route of routes) {
    try {
      if (
        await hasBrowserPageCode(route.slug, { ...pageProject, expectedFile: route.file }) &&
        !await isServerRenderedPage(route.slug, pageProject)
      ) browserRoutes.push(route);
    } catch (error) {
      // Rendering owns missing-page reporting; discovery can include paths that do not resolve.
      if (!(error instanceof VeryfrontError && error.slug === "file-not-found")) throw error;
    }
  }
  if (browserRoutes.length === 0) return { manifest: null, chunks: 0 };

  logger.debug("Running code splitter...");

  const splitter = createCodeSplitter({
    projectDir,
    outDir: join(outputDir, "_veryfront/chunks"),
    mode: "production",
    routes: browserRoutes.map(({ path, file, slug }) => ({
      path,
      file,
      name: slug.replaceAll("/", "-"),
    })),
    shared: ["react", "react-dom"],
    external: [],
  });

  const { entries, shared, manifest } = await splitter.split();
  const chunks = entries.size + shared.size;

  logger.debug(`Created ${chunks} chunks`);

  return { manifest, chunks };
}
