import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { ApiCacheBackend, CacheBackends } from "#veryfront/cache/backend.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { VeryfrontApiClient } from "../../veryfront-api-client/index.ts";
import { __injectDepsForTests, APIRouteHandler } from "#veryfront/routing/api/handler.ts";
import { FileCache, initializeFileCacheBackend } from "../cache/file-cache.ts";
import { DirectoryOperations } from "./directory-operations.ts";
import { PathNormalizer } from "./path-normalizer.ts";
import { runWithRequestContext } from "./request-context.ts";

it("repeated preview API requests do not rewrite directory listings to the shared cache", async () => {
  const api = { apiBaseUrl: "https://api.example.com", apiToken: "test-token" };
  const backend = new ApiCacheBackend({ ...api, circuitBreakerName: "preview-route-cache" });
  const writes: string[] = [];
  backend.set = (key) => {
    if (key.startsWith("dir:")) writes.push(key);
    return Promise.resolve();
  };
  const original = CacheBackends.file;
  CacheBackends.file = () => Promise.resolve(backend);
  try {
    assertEquals(await initializeFileCacheBackend(), true);
    let projectSlug = "test-project";
    const branch = "main-dev";
    const adapter = createMockAdapter();
    const addRoute = (route: string) => {
      const path = `app/api/${route}/route.ts`;
      adapter.fs.files.set("/project/" + path, "export function GET() {}");
      return path;
    };
    let path = addRoute("ping");
    const directories = new DirectoryOperations(
      new VeryfrontApiClient({ ...api, projectSlug }),
      new FileCache(),
      new PathNormalizer("/project"),
      {
        isProductionMode: () => false,
        getReleaseId: () => null,
        getContentContext: () => ({ sourceType: "branch", projectSlug, branch }),
        getFileList: () => Promise.resolve([{ path }]),
      },
    );
    adapter.fs.readDir = async function* (dir) {
      yield* await directories.readdir(dir);
    };
    __injectDepsForTests({
      loadHandlerModule: () => Promise.resolve({ GET: () => new Response("ok") }),
    });

    const request = (route: string, token = api.apiToken) =>
      runWithRequestContext(
        { projectSlug, branch, token, productionMode: false },
        async () => {
          // Preview creates a fresh handler and discovers routes on each request.
          const handler = new APIRouteHandler("/project", adapter);
          try {
            await handler.initialize();
            const response = await handler.handle(new Request("http://localhost/api/" + route), {
              projectDir: "/project",
              adapter,
              securityConfig: null,
              isLocalProject: true,
            });
            assertEquals(await response?.text(), "ok");
          } finally {
            handler.destroy();
          }
        },
      );

    await request("ping");
    const first = writes.length;
    await request("ping");
    assertEquals([first, writes.length - first], [0, 0]);

    path = addRoute("edited");
    directories.clearTree();
    await request("edited");

    // A different credential or project must see its own tree without a manual clear.
    path = addRoute("private");
    await request("private", "other-token");
    projectSlug = "other-project";
    path = addRoute("other");
    await request("other", "other-token");
    assertEquals(writes, []);
  } finally {
    CacheBackends.file = original;
    __injectDepsForTests(null);
  }
});
