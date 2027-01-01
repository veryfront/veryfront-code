/** What a browser may receive as the code of a page. @module server/shared/page-module-source */

import { isAbsolute } from "#veryfront/compat/path/index.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { hasClientFileName, hasUseClientDirective } from "#veryfront/rendering/rsc/page-island.ts";
import { stripServerOnlyExportsWhereSupported } from "#veryfront/transforms/pipeline/stages/browser-server-exports-strip.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { PageResolver } from "#veryfront/rendering/page-resolution/index.ts";
import { getAppRouterRole, isPlainScript } from "#veryfront/modules/server/browser-modules.ts";
import {
  checkModuleAddress,
  type ModuleAddress,
} from "#veryfront/modules/server/module-address.ts";
import {
  configuredRoutePath,
  isTestPageFile,
  normalizeLogicalPath,
  pathBelowRoot,
  routeForPage,
} from "#veryfront/release-assets/route-path.ts";
import { isPageFileListsEnabled } from "#veryfront/release-assets/page-file-lists-setting.ts";
import type { EntityInfo, RenderResult } from "#veryfront/types";
import { isRSCEnabled } from "#veryfront/utils";

const SCRIPT_PAGE = /\.[jt]sx?$/;

interface PageProject {
  projectDir: string;
  projectId?: string;
  config?: VeryfrontConfig;
  adapter: RuntimeAdapter;
}

function hasClientBoundary({ content, path }: EntityInfo["entity"]): boolean {
  return hasUseClientDirective(content, path) || hasClientFileName(path);
}

/**
 * Whether a page renders only on the server, so that no browser code belongs to
 * it: an App Router component without a client boundary, with RSC enabled.
 */
export async function isServerRenderedPage(
  slug: string,
  project: PageProject,
  signal?: AbortSignal,
): Promise<boolean> {
  const { projectDir, projectId, config = {}, adapter } = project;
  if (!isRSCEnabled(config)) return false;
  const resolver = new PageResolver({ projectDir, projectId, config, adapter });
  const page = (await resolver.resolveAppPage(slug, { signal }))?.entity;
  return page !== undefined && SCRIPT_PAGE.test(page.path) && !hasClientBoundary(page);
}

/**
 * Adapters name a file with the project directory in front, or from inside it when
 * they don't use the directory. Null for a file outside the project.
 */
function toProjectPath(path: string, projectDir: string): string | null {
  if (isAbsolute(path)) return pathBelowRoot(path, projectDir);
  const below = isAbsolute(projectDir) ? null : pathBelowRoot(path, projectDir);
  return below ?? normalizeLogicalPath(path);
}

/** How the release answers for the address of a page's code. Pages can list it by hash. */
export async function checkPageAddress(
  slug: string,
  project: PageProject & {
    releaseId?: string | null;
    isLocalProject?: boolean;
    resolvedEnvironment?: string;
    requestContext?: { mode?: string };
  },
  signal?: AbortSignal,
): Promise<ModuleAddress> {
  const { projectDir, projectId, config = {}, adapter, releaseId } = project;
  const environment = project.resolvedEnvironment ?? project.requestContext?.mode;
  if (!releaseId || !projectId || project.isLocalProject || environment !== "production") {
    return { access: "open" };
  }
  if (!isPageFileListsEnabled(projectId)) return { access: "open" };
  const resolver = new PageResolver({ projectDir, projectId, config, adapter });
  const { entity } = await resolver.resolvePage(slug, { signal });
  const path = toProjectPath(entity.path, projectDir);
  if (path === null) return { access: "open" };
  const address = await checkModuleAddress(
    { adapter, projectDir, projectId, releaseId, config },
    path,
  );
  // The code of a Markdown page also holds its frontmatter, which its module address leaves out.
  return address.access === "named" && /\.mdx?$/.test(path) ? { access: "closed" } : address;
}

/**
 * Whether the browser may receive the code of a page from a server that isn't
 * local development. Test files and private folders hold no pages for it. An App
 * Router page with its own file name, such as `app/about.tsx`, needs a client boundary.
 */
export async function hasBrowserPageCode(
  slug: string,
  project: PageProject & { expectedFile?: string },
  signal?: AbortSignal,
): Promise<boolean> {
  const { projectDir, projectId, config = {}, adapter } = project;
  const resolver = new PageResolver({ projectDir, projectId, config, adapter });
  const { entity } = await resolver.resolvePage(slug, { signal });
  const path = toProjectPath(entity.path, projectDir);
  if (path === null || isTestPageFile(path)) return false;
  // A different router or extension can win the same slug as a discovered entry.
  if (
    project.expectedFile !== undefined && path !== toProjectPath(project.expectedFile, projectDir)
  ) {
    return false;
  }
  const role = getAppRouterRole(path, config);
  if (role === "reserved") return true;
  if (role === "named" || (role === "shared" && isPlainScript(path))) {
    return hasClientBoundary(entity);
  }
  const pagePath = configuredRoutePath(path, config.directories, "pages");
  return pagePath !== null && routeForPage(pagePath.replace(/\.md$/, ".mdx")) !== null;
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
  return await stripServerOnlyExportsWhereSupported(
    pageModule.code,
    // Only the ending matters. The slug can hold what a visitor typed, so it stays out of the log.
    "page.mdx",
    {
      dropServerDestructuring: true,
      dropContentExports: true,
    },
  );
}
