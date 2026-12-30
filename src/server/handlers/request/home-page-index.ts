/**
 * Which page a name opens.
 *
 * @module server/handlers/request/home-page-index
 */

import { PageResolver } from "#veryfront/rendering/page-resolution/index.ts";
import { resolveRenderComponent } from "#veryfront/server/services/rsc/orchestrators/component-resolver.ts";
import { getRendererForProject } from "#veryfront/server/shared/renderer-factory.ts";
import { DOCUMENT_STATE_HEADER, readDocumentState } from "#veryfront/routing/page-data-address.ts";
import { serverLogger } from "#veryfront/utils";
import { createHandlerDependencyPinningSource } from "../utils/dependency-pinning-source.ts";
import {
  readSnapshotHeader,
  resolveSnapshotForRequest,
} from "../utils/dependency-snapshot-protocol.ts";
import type { HandlerContext } from "../types.ts";

const logger = serverLogger.component("home-page-index");

async function namesHomePage(
  fileOf: (slug: string) => Promise<string | null>,
): Promise<boolean> {
  const home = await fileOf("");
  if (home === null || home.includes("[")) return false;
  const index = await fileOf("index");
  return index === null || index === home;
}

function createPageResolver(ctx: HandlerContext): PageResolver {
  const { projectDir, projectId, adapter, config = {} } = ctx;
  return new PageResolver({ projectDir, projectId, config, adapter });
}

/** Whether the project has a page for a name, such as `docs/guide`. */
export async function hasPage(
  ctx: HandlerContext,
  name: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return await createPageResolver(ctx).pageExists(name.replace(/\/$/, ""), { signal });
}

/**
 * Whether the browser has to load the page as a document, so that its data is of no use. That
 * depends on the page and on the document the browser has, never on what the visitor may
 * see. A page that can't be read counts, too: the document then shows what is wrong.
 */
export async function opensAsDocument(
  ctx: HandlerContext,
  name: string,
  request: Request,
): Promise<boolean> {
  try {
    // A document that was built from other packages can't show the page, either.
    const packages = await resolveSnapshotForRequest(
      createHandlerDependencyPinningSource(ctx),
      readSnapshotHeader(request.headers),
    );
    if (packages.kind === "conflict") return true;
    const renderer = await getRendererForProject(ctx);
    return await renderer.opensAsDocument(
      name.replace(/\/$/, ""),
      readDocumentState(request.headers.get(DOCUMENT_STATE_HEADER)),
      request.signal,
    );
  } catch (error) {
    logger.debug("Page can't be read before middleware runs", { name, error });
    return true;
  }
}

/** Whether `/index` names the home page, not a page or a dynamic value of its own. */
export function isHomePageIndex(ctx: HandlerContext, signal?: AbortSignal): Promise<boolean> {
  const resolver = createPageResolver(ctx);
  return namesHomePage(async (slug) =>
    await resolver.pageExists(slug, { signal })
      ? (await resolver.resolvePage(slug, { signal })).entity.path
      : null
  );
}

/** The RSC endpoints only look in the app folder. */
function findComponent(
  ctx: HandlerContext,
  name: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const appDir = ctx.config?.directories?.app ?? "app";
  return resolveRenderComponent(name, ctx.projectDir, ctx.adapter, appDir, signal);
}

/** `hasPage` for the RSC endpoints. */
export async function hasPageComponent(
  ctx: HandlerContext,
  name: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return await findComponent(ctx, name, signal) !== null;
}

/** `isHomePageIndex` for the RSC endpoints. */
export function isHomeComponentIndex(ctx: HandlerContext, signal?: AbortSignal): Promise<boolean> {
  return namesHomePage((name) => findComponent(ctx, name, signal));
}
