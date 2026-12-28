/** What a browser may receive as the code of a page. @module server/shared/page-module-source */

import type { VeryfrontConfig } from "#veryfront/config";
import { relative } from "#veryfront/compat/path/index.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { classifyBrowserModuleSourcePath } from "#veryfront/modules/server/browser-module-admission.ts";
import { hasClientFileName, hasUseClientDirective } from "#veryfront/rendering/rsc/page-island.ts";
import { stripServerOnlyExports } from "#veryfront/transforms/pipeline/stages/browser-server-exports-strip.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { PageResolver } from "#veryfront/rendering/page-resolution/index.ts";
import type { RenderResult } from "#veryfront/types";
import { isRSCEnabled } from "#veryfront/utils";
import { isWithinDirectory } from "#veryfront/utils/path-utils.ts";

const SCRIPT_PAGE = /\.[jt]sx?$/;

/**
 * Whether a page renders only on the server, so that no browser code belongs to
 * it: an App Router component without a client boundary, with RSC enabled.
 */
export async function isServerRenderedPage(
  slug: string,
  project: {
    projectDir: string;
    projectId?: string;
    config?: VeryfrontConfig;
    adapter: RuntimeAdapter;
  },
  signal?: AbortSignal,
): Promise<boolean> {
  const { projectDir, projectId, config = {}, adapter } = project;
  if (!isRSCEnabled(config)) return false;
  const resolver = new PageResolver({ projectDir, projectId, config, adapter });
  const { entity: page } = await resolver.resolvePage(slug, { signal });
  // An adapter may name a page by its path in the project.
  const path = isWithinDirectory(projectDir, page.path)
    ? relative(projectDir, page.path)
    : page.path;
  return SCRIPT_PAGE.test(path) &&
    classifyBrowserModuleSourcePath(path, {
      config,
      rscEnabled: true,
    }).requiresClientBoundary &&
    !hasUseClientDirective(page.content, path) && !hasClientFileName(path);
}

/**
 * The code of a rendered page for the browser. The compiler of MDX pages keeps
 * their server data functions, which the browser transform of TSX pages removes.
 */
export async function getBrowserPageCode(
  pageModule: NonNullable<RenderResult["pageModule"]>,
): Promise<string> {
  if (pageModule.type !== "mdx") return pageModule.code;
  await ensureDefaultParserContracts();
  return await stripServerOnlyExports(pageModule.code, `${pageModule.slug || "index"}.mdx`);
}
