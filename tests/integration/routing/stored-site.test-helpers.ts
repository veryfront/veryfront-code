import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { createAdapter } from "#veryfront/platform/adapters/fs/veryfront/adapter.test-helpers.ts";
import { wrapFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { ApiHandlerWrapper } from "#veryfront/server/handlers/request/api/index.ts";
import { ModuleHandler } from "#veryfront/server/handlers/request/module/index.ts";
import { RSCHandler } from "#veryfront/server/handlers/request/rsc/index.ts";
import { SnippetHandler } from "#veryfront/server/handlers/request/snippet.handler.ts";
import { SSRHandler } from "#veryfront/server/handlers/request/ssr/ssr.handler.ts";
import { StaticHandler } from "#veryfront/server/handlers/request/static.handler.ts";
import { ProjectMiddlewareRuntime } from "#veryfront/server/runtime-handler/project-middleware.ts";
import type { HandlerContext } from "#veryfront/types";

/** Answers a pattern as the API does, where `*` matches any characters. */
function search(paths: string[], pattern: string): string[] {
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  const matcher = new RegExp(`^${source.join(".*")}$`);
  return paths.filter((path) => matcher.test(path));
}

export interface StoredSite {
  name: string;
  /** Left out to let the files decide. */
  router?: "app" | "pages";
  environment: "production" | "preview";
  files: Record<string, string>;
  /** Whether React Server Components are enabled. They are by default here. */
  rsc?: boolean;
  directories?: { app?: string; pages?: string };
  /** Release ID or preview branch. */
  source?: string;
  /** Project that several sources belong to. */
  project?: string;
  /** The project's root middleware. */
  middleware?: MiddlewareHandler;
  /** Whether root middleware gets one address for each page. */
  normalizeUrl?: boolean;
}

export type SiteRequest = (
  address: string,
  method?: string,
  headers?: Record<string, string>,
) => Promise<Response>;

/** Serve a project stored in the API through the request handlers that open pages. */
export async function withStoredSite(
  {
    name,
    router,
    environment,
    files,
    rsc = true,
    directories,
    source,
    project,
    middleware,
    normalizeUrl,
  }: StoredSite,
  run: (request: SiteRequest) => Promise<void>,
): Promise<void> {
  const projectSlug = project ?? `${name}-${router}-${environment}`;
  const projectDir = `/${projectSlug}`;
  const releaseId = source ?? "release-1";
  const branch = source ?? "main";
  const adapter = createAdapter({
    projectDir,
    veryfront: {
      apiBaseUrl: "https://api.example.com",
      apiToken: "test-token",
      projectSlug,
      cache: { enabled: true },
    },
  });
  const list = () =>
    Promise.resolve(
      Object.entries(files).map(([path, content]) => ({
        path,
        content,
        size: content.length,
        updated_at: "2026-01-01T00:00:00Z",
      })),
    );
  const read = (path: string) =>
    files[path] === undefined
      ? Promise.reject(new Error(`404 Not Found: ${path}`))
      : Promise.resolve(files[path]);
  const readBytes = async (path: string) => new TextEncoder().encode(await read(path));
  Object.assign(adapter.getClient(), {
    initialize: () => Promise.resolve(),
    getProjectSlug: () => projectSlug,
    getProjectId: () => projectSlug,
    getCachedProject: () => ({ provider: "veryfront", layout: "default" }),
    listAllFiles: list,
    listPublishedFiles: list,
    listFiles: async ({ pattern }: { pattern?: string } = {}) => {
      const all = await list();
      if (!pattern) return { files: all };
      const matched = search(all.map((file) => file.path), pattern);
      return { files: all.filter((file) => matched.includes(file.path)) };
    },
    getFileContent: read,
    getPublishedFileContent: read,
    getFileContentBytesWithinLimit: readBytes,
    getPublishedFileContentBytesWithinLimit: readBytes,
    // The release has no built assets.
    getReleaseAssetManifest: () => Promise.resolve(null),
  });
  adapter.setContentContext(
    environment === "production"
      ? { sourceType: "release", projectSlug, releaseId }
      : { sourceType: "branch", projectSlug, branch },
  );
  await adapter.initialize();
  const ctx: HandlerContext = {
    projectDir,
    projectSlug,
    projectId: projectSlug,
    adapter: { ...await runtime.get(), fs: wrapFSAdapter(adapter) },
    securityConfig: null,
    config: { router, directories, experimental: { rsc }, middleware: { normalizeUrl } },
    isLocalProject: false,
    allowHostProjectCodeExecution: true,
    resolvedEnvironment: environment,
    releaseId: environment === "production" ? releaseId : undefined,
    requestContext: { mode: environment, branch } as HandlerContext["requestContext"],
  };
  const projectMiddleware = new ProjectMiddlewareRuntime({
    loadMiddleware: () => Promise.resolve(middleware ? [middleware] : []),
  });
  const openPage = async (request: Request): Promise<Response | undefined> => {
    for (
      const handler of [
        new ModuleHandler(),
        new RSCHandler(),
        new ApiHandlerWrapper(projectDir, ctx.adapter),
        new SnippetHandler(),
        new StaticHandler(),
        new SSRHandler(),
      ]
    ) {
      const { response } = await handler.handle(request, ctx);
      if (response) return response;
    }
    return undefined;
  };
  try {
    await run(async (address, method = "GET", headers = {}) => {
      const request = new Request(`http://localhost${address}`, { method, headers });
      const response = await projectMiddleware.execute({
        request,
        handlerContext: ctx,
        isSharedProxy: false,
        next: () => openPage(request),
      });
      return response ?? new Response(null, { status: 404 });
    });
  } finally {
    adapter.dispose();
  }
}
