import { join, relative } from "veryfront/internal/platform/path";
import { runtime } from "#cli/runtime-adapter";
import { getConfig } from "veryfront/config";
import { cliLogger } from "#cli/utils";
import { ApiRouteMatcher, discoverAppRoutes, discoverPagesRoutes } from "veryfront/routing";
import { RouteDiscovery } from "veryfront/server";
import { createSuccessEnvelope, outputJson } from "../../shared/json-output.ts";

export interface RoutesOptions {
  projectDir: string;
  json?: boolean;
}

export async function routesCommand(
  projectDir: string,
  options: { json?: boolean } = {},
): Promise<void> {
  const adapter = await runtime.get();
  const config = await getConfig(projectDir, adapter);

  const pageRouter = new ApiRouteMatcher();
  let pageRoutes: Array<{ pattern: string; page: string }> = [];
  try {
    await new RouteDiscovery(projectDir, adapter, pageRouter, config).discoverRoutes();
    pageRoutes = pageRouter.listRoutes();
  } finally {
    pageRouter.destroy();
  }

  const pages = pageRoutes
    .map((route) => ({
      pattern: route.pattern,
      file: toProjectRelativePath(projectDir, route.page),
    }))
    .sort((a, b) => a.pattern.localeCompare(b.pattern));

  const apiRouter = new ApiRouteMatcher();
  let apiRoutes: Array<{ pattern: string; page: string }> = [];
  try {
    const pagesDir = config.directories?.pages ?? "pages";
    const apiDir = join(projectDir, pagesDir, "api");
    if (await adapter.fs.exists(apiDir)) {
      await discoverPagesRoutes(apiRouter, apiDir, "/api", adapter);
    }

    const appDir = join(projectDir, config.directories?.app ?? "app");
    if (await adapter.fs.exists(appDir)) {
      await discoverAppRoutes(apiRouter, appDir, "", adapter);
    }

    apiRoutes = apiRouter.listRoutes();
  } finally {
    apiRouter.destroy();
  }

  const apis = apiRoutes
    .map((route) => ({
      pattern: route.pattern,
      file: toProjectRelativePath(projectDir, route.page),
    }))
    .sort((a, b) => a.pattern.localeCompare(b.pattern));

  if (options.json) {
    await outputJson(createSuccessEnvelope("routes", { pages, apis }));
    return;
  }

  cliLogger.info("Pages:");
  for (const p of pages) {
    cliLogger.info(`  ${p.pattern} -> ${p.file}`);
  }

  // Emit the section break directly: a leading "\n" inside the message would be
  // prefixed by the CLI logger, printing a bare glyph line and a flush-left heading.
  console.log("");
  cliLogger.info("API:");
  for (const a of apis) {
    cliLogger.info(`  ${a.pattern} -> ${a.file}`);
  }
}

function toProjectRelativePath(projectDir: string, path: string): string {
  return path.startsWith(projectDir) ? relative(projectDir, path) : path;
}
