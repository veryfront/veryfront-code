import { stop as stopEsbuild } from "#veryfront/platform/compat/esbuild.ts";
import { __setProjectBuildLimiterForTests } from "#veryfront/routing/api/module-loader/source-analysis-pool.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import type { MiddlewareHandler } from "#veryfront/middleware/core/types.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import {
  createAdapter,
  getAdapterTestTransport,
  waitFor,
} from "#veryfront/platform/adapters/fs/veryfront/adapter.test-helpers.ts";
import { createDefaultInvalidationCallbacks } from "#veryfront/platform/adapters/fs/veryfront/default-invalidation-callbacks.ts";
import { wrapFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { registerManifestFetcherForRelease } from "#veryfront/release-assets/manifest-cache.ts";
import type { ReleaseAssetManifest } from "#veryfront/release-assets/manifest-schema.ts";
import { ApiHandlerWrapper } from "#veryfront/server/handlers/request/api/index.ts";
import { ModuleHandler } from "#veryfront/server/handlers/request/module/index.ts";
import { RSCHandler } from "#veryfront/server/handlers/request/rsc/index.ts";
import { SnippetHandler } from "#veryfront/server/handlers/request/snippet.handler.ts";
import { SSRHandler } from "#veryfront/server/handlers/request/ssr/ssr.handler.ts";
import { StaticHandler } from "#veryfront/server/handlers/request/static.handler.ts";
import { createHandlerRegistry } from "#veryfront/server/runtime-handler/index.ts";
import { readPageDataRequest } from "#veryfront/server/runtime-handler/page-data-request.ts";
import { ProjectMiddlewareRuntime } from "#veryfront/server/runtime-handler/project-middleware.ts";
import type { Handler, HandlerContext } from "#veryfront/types";

/** Answers a pattern as the API does, where `*` matches any characters. */
function search(paths: string[], pattern: string): string[] {
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  const matcher = new RegExp(`^${source.join(".*")}$`);
  return paths.filter((path) => matcher.test(path));
}

export interface StoredSite {
  name: string;
  /** Render project code in its own worker, as hosted sites do. */
  isolated?: boolean;
  /** Left out to let the files decide. */
  router?: "app" | "pages";
  app?: string | false;
  environment: "production" | "preview";
  files: Record<string, string>;
  /** Whether React Server Components are enabled. They are by default here. */
  rsc?: boolean;
  directories?: { app?: string; pages?: string };
  /** The build whose files a published site uses. */
  release?: { projectId: string; releaseId: string; manifest: ReleaseAssetManifest };
  /** Whether all of the server's handlers answer, not only those that open pages. */
  allHandlers?: boolean;
  /** Release ID or preview branch. */
  source?: string;
  /** Project that several sources belong to. */
  project?: string;
  /** The project's root middleware. */
  middleware?: MiddlewareHandler;
  /** Whether root middleware gets one address for each page. */
  normalizeUrl?: boolean;
  /** Whether the server may run the project's code itself. It may by default here. */
  hostExecution?: boolean;
  /** Whether the server runs without the proxy in front of it. */
  standalone?: boolean;
  /** The folder of the project's own build. */
  outDir?: string;
  /** Files that can't be read while they are in this set. */
  unreadable?: ReadonlySet<string>;
}

export type SiteRequest = (
  address: string,
  method?: string,
  headers?: Record<string, string>,
  body?: string,
) => Promise<Response>;

/** Save a file of a preview while it is served, as the API reports it to the server. */
export type SiteEdit = (path: string, content: string) => Promise<void>;

type RunSite = (
  request: SiteRequest,
  handlers: ReadonlyArray<Handler>,
  edit: SiteEdit,
) => Promise<void>;

/** Serve a project stored in the API through the server's request handlers. */
async function serveStoredSite(
  {
    name,
    router,
    app,
    environment,
    files,
    rsc = true,
    directories,
    release,
    allHandlers = false,
    source,
    project,
    middleware,
    normalizeUrl,
    hostExecution = true,
    standalone = false,
    outDir,
    unreadable = new Set(),
  }: StoredSite,
  run: RunSite,
): Promise<void> {
  const projectSlug = project ?? `${name}-${router}-${environment}`;
  const projectDir = `/${projectSlug}`;
  const projectId = release?.projectId ?? projectSlug;
  const releaseId = release?.releaseId ?? source ?? "release-1";
  const branch = source ?? "main";
  const adapter = createAdapter({
    projectDir,
    // As the server does, so that an edit clears what was stored for the project.
    invalidationCallbacks: createDefaultInvalidationCallbacks(),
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
        content: unreadable.has(path) ? undefined : content,
        size: content.length,
        updated_at: "2026-01-01T00:00:00Z",
      })),
    );
  const read = (path: string) => {
    if (unreadable.has(path)) return Promise.reject(new Error("The storage did not answer"));
    return files[path] === undefined
      ? Promise.reject(new Error(`404 Not Found: ${path}`))
      : Promise.resolve(files[path]);
  };
  const readBytes = async (path: string) => new TextEncoder().encode(await read(path));
  Object.assign(adapter.getClient(), {
    initialize: () => Promise.resolve(),
    getProjectSlug: () => projectSlug,
    getProjectId: () => projectId,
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
    // The API itself has no built assets. A site can bring its own as `release`.
    getReleaseAssetManifest: () => Promise.resolve(null),
  });
  // No stylesheet is stored for the project.
  Object.defineProperty(adapter.getClient(), "styleArtifacts", {
    value: {
      get: () => Promise.resolve({ status: "building" }),
      update: () => Promise.resolve(),
    },
  });
  adapter.setContentContext(
    environment === "production"
      ? { sourceType: "release", projectSlug, releaseId }
      : { sourceType: "branch", projectSlug, branch },
  );
  await adapter.initialize();
  const manifest = release?.manifest;
  const removeManifest = manifest && registerManifestFetcherForRelease(
    releaseId,
    () => Promise.resolve({ state: "ready", manifest_version: 1, manifest }),
  );
  const ctx: HandlerContext = {
    projectDir,
    projectSlug,
    projectId,
    adapter: { ...await runtime.get(), fs: wrapFSAdapter(adapter) },
    securityConfig: null,
    config: {
      router,
      app,
      directories,
      build: outDir ? { outDir } : undefined,
      experimental: { rsc },
      middleware: { normalizeUrl },
    },
    isLocalProject: false,
    isProxyMode: standalone ? false : undefined,
    allowHostProjectCodeExecution: hostExecution,
    resolvedEnvironment: environment,
    releaseId: environment === "production" ? releaseId : undefined,
    requestContext: { mode: environment, branch } as HandlerContext["requestContext"],
  };
  const projectMiddleware = new ProjectMiddlewareRuntime({
    loadMiddleware: () => Promise.resolve(middleware ? [middleware] : []),
  });
  const registry = allHandlers
    ? createHandlerRegistry(projectDir, ctx.adapter).registry
    : undefined;
  const handlers = registry?.getHandlers() ?? [
    new ModuleHandler(),
    new RSCHandler(),
    new ApiHandlerWrapper(projectDir, ctx.adapter),
    new SnippetHandler(),
    new StaticHandler(),
    new SSRHandler(),
  ];
  const answer = async (request: Request): Promise<Response | undefined> => {
    if (registry) return await registry.execute(request, ctx) ?? undefined;
    for (const handler of handlers) {
      const { response } = await handler.handle(request, ctx);
      if (response) return response;
    }
    return undefined;
  };
  try {
    await run(
      async (address, method = "GET", headers = {}, body = "") => {
        const init: RequestInit = { method, headers };
        if (body) init.body = body;
        const request = readPageDataRequest(new Request(`http://localhost${address}`, init));
        const response = await projectMiddleware.execute({
          request,
          handlerContext: ctx,
          isSharedProxy: false,
          next: () => answer(request),
        });
        return response ?? new Response(null, { status: 404 });
      },
      handlers,
      async (path, content) => {
        files[path] = content;
        const transport = getAdapterTestTransport(adapter);
        const messages = transport.sockets.at(-1)!.sentMessages;
        const answered = messages.length;
        transport.poke({ branchName: branch, changedPaths: [path] });
        // Sent when the server is done with the edit. Before that the source changes twice.
        await waitFor(() => Promise.resolve(messages.length > answered));
      },
    );
  } finally {
    removeManifest?.();
    adapter.dispose();
  }
}

/** Serve a stored site with the requested project execution mode. */
export async function withStoredSite(
  site: StoredSite,
  run: RunSite,
): Promise<void> {
  if (!site.isolated) return await serveStoredSite(site, run);
  const flags = ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_DATA", "WORKER_ISOLATION_SSR"];
  const previous = flags.map((flag) => Deno.env.get(flag));
  try {
    for (const flag of flags) Deno.env.set(flag, "1");
    await __resetPoolForTests();
    await runWithExactSourceIntegrationPolicy(
      { schemaVersion: 1, mode: "unrestricted" },
      () => serveStoredSite(site, run),
    );
  } finally {
    for (const [index, flag] of flags.entries()) {
      const value = previous[index];
      if (value === undefined) Deno.env.delete(flag);
      else Deno.env.set(flag, value);
    }
    await __resetPoolForTests();
    __setProjectBuildLimiterForTests(undefined)?.close();
    await stopEsbuild();
  }
}
