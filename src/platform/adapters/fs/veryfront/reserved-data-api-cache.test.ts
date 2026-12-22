import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { ApiCacheBackend, CacheBackends } from "#veryfront/cache/backend.ts";
import { initializeFileCacheBackend } from "../cache/file-cache.ts";
import { createAdapter } from "./adapter.test-helpers.ts";
import { buildFileListCacheKey, buildStatCacheKeyPrefix } from "./cache-keys.ts";
import {
  scopeFileListCacheKeyToRequestAuthority,
  scopeFileOperationToRequestAuthority,
} from "./request-authority.ts";
import { runWithRequestContext } from "./request-context.ts";

it("reserved data writes remove every authority listing from the shared API cache", async () => {
  const stored = new Map<string, string>();
  const patterns: string[] = [];
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  const originalFileBackend = CacheBackends.file;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  const backend = new ApiCacheBackend({
    apiBaseUrl: "https://api.example.com",
    apiToken: "test-token",
    circuitBreakerName: "reserved-data-api-cache",
  });
  CacheBackends.file = () => Promise.resolve(backend);
  try {
    await initializeFileCacheBackend();

    // Fake only the HTTP boundary. The real backend still sanitizes concrete
    // keys and validates deletion patterns before they reach this fake.
    const transport = backend as unknown as {
      request: (method: string, path: string, body?: Record<string, string>) => Promise<unknown>;
    };
    transport.request = (method, path, body = {}) => {
      const url = new URL(path, "https://api.example.com");
      const entryPrefix = "/entries/";
      if (method === "DELETE" && url.pathname === "/entries") {
        const pattern = url.searchParams.get("pattern");
        assertExists(pattern);
        patterns.push(pattern);
        const glob = new RegExp(
          `^${
            pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")
          }$`,
        );
        for (const key of stored.keys()) {
          if (glob.test(key)) stored.delete(key);
        }
        return Promise.resolve({ ok: true });
      }
      if (url.pathname.startsWith(entryPrefix)) {
        const key = decodeURIComponent(url.pathname.slice(entryPrefix.length));
        if (method === "PUT") {
          assertExists(body.value);
          stored.set(key, body.value);
          return Promise.resolve({ key, expires_at: null });
        }
        if (method === "GET") {
          const value = stored.get(key) ?? null;
          return Promise.resolve({ key, found: value !== null, value, expires_at: null });
        }
        if (method === "DELETE") {
          const status = stored.delete(key) ? "deleted" : "absent";
          return Promise.resolve({ key, status });
        }
      }
      throw new Error(`Unexpected cache operation: ${method} ${url.pathname}`);
    };
    {
      for (
        const branch of [
          "main",
          "feature/foo",
          "feature%2Ffoo",
          "feature/東京",
          "vf-sanitized",
          "x".repeat(600),
        ]
      ) {
        const patternCountBefore = patterns.length;
        const request = (token: string) => ({
          projectSlug: "test-project",
          token,
          productionMode: false,
          branch,
        });
        await runWithRequestContext(request("writer-token"), async () => {
          const adapter = createAdapter({
            veryfront: {
              apiBaseUrl: "https://api.example.com",
              apiToken: "test-token",
              projectSlug: "test-project",
              contentSource: { type: "branch", branch: "main" },
              cache: { enabled: true },
            },
          });
          const files = [{ path: "agents/support.ts", content: "export default 1;" }];
          const created = { path: "knowledge/new.md", content: "new", type: "file", size: 3 };
          adapter.setContentContext({
            sourceType: "branch",
            projectSlug: "test-project",
            branch,
          });
          const client = adapter.getClient() as unknown as {
            initialize: () => Promise<void>;
            getProjectSlug: () => string;
            getProjectId: () => string;
            getCachedProject: () => { provider: string; layout: string };
            listAllFiles: () => Promise<typeof files>;
            getFile: () => Promise<typeof created>;
            searchFiles: () => Promise<Array<{ path: string }>>;
          };
          client.initialize = () => Promise.resolve();
          client.getProjectSlug = () => "test-project";
          client.getProjectId = () => "project-123";
          client.getCachedProject = () => ({ provider: "veryfront", layout: "default" });
          client.listAllFiles = () => Promise.resolve(files);
          client.getFile = () => Promise.resolve(created);
          const internals = adapter as unknown as {
            wsManager: { connect: () => void };
            cache: {
              setAsync: (key: string, value: unknown) => Promise<void>;
              deleteByPrefixAndInfixAsync: (prefix: string, infix: string) => Promise<number>;
            };
          };

          try {
            await adapter.initialize();
            const context = adapter.getContentContext();
            assertExists(context);
            const sourceKey = buildFileListCacheKey(context);
            const writerKey = scopeFileListCacheKeyToRequestAuthority(sourceKey);
            const readerKey = await runWithRequestContext(
              request("reader-token"),
              () => Promise.resolve(scopeFileListCacheKeyToRequestAuthority(sourceKey)),
            );
            const otherBranchKey = scopeFileListCacheKeyToRequestAuthority(
              buildFileListCacheKey({ ...context, branch: "other" }),
            );
            for (const key of [sourceKey, writerKey, readerKey, otherBranchKey]) {
              await internals.cache.setAsync(key, files);
              assertExists(await backend.get(key), "the API backend must hold the stale listing");
            }

            await adapter.refreshReservedDataPaths([created.path]);

            for (const key of [sourceKey, writerKey, readerKey]) {
              assertEquals(await backend.get(key), null, "the stale shared listing must be gone");
            }
            assertExists(await backend.get(otherBranchKey), "another branch must remain cached");
            assertEquals(
              patterns.length,
              patternCountBefore + 1,
              "authority invalidation must reach the shared API",
            );

            // Cached resolutions of every credential must go too.
            const spelling = "knowledge/fresh/created";
            const statPrefix = buildStatCacheKeyPrefix(context);
            const scopes: string[] = [];
            for (const token of ["writer-token", "reader-token"]) {
              await runWithRequestContext(request(token), () => {
                scopes.push(scopeFileOperationToRequestAuthority(statPrefix));
                return Promise.resolve();
              });
            }
            // A path the deletion pattern could not reach is not stored at all.
            client.searchFiles = () => Promise.resolve([]);
            const unreachable = ["knowledge/my notes/created"];
            if (branch.length > 512) unreachable.push(spelling);
            for (const name of unreachable) {
              assertEquals(await adapter.resolveFile(name), null);
              // Answers are written without waiting for the backend.
              await new Promise((resolve) => setTimeout(resolve, 5));
              assertEquals(await backend.get(`${scopes[0]}:resolve:${name}`), null);
            }
            if (branch.length > 512) return;
            for (const scope of scopes) {
              for (const name of [spelling, "components/Missing"]) {
                await internals.cache.setAsync(`${scope}:resolve:${name}`, "__NOT_FOUND__");
                assertExists(await backend.get(`${scope}:resolve:${name}`));
              }
            }
            await internals.cache.deleteByPrefixAndInfixAsync(
              `${statPrefix}:`,
              ":resolve:knowledge",
            );
            for (const scope of scopes) {
              assertEquals(await backend.get(`${scope}:resolve:${spelling}`), null);
              assertExists(await backend.get(`${scope}:resolve:components/Missing`));
            }
            assertEquals(
              warnings.filter((args) =>
                args.some((arg) => String(arg).includes("Refusing unsafe del-pattern"))
              ).length,
              0,
            );
          } finally {
            adapter.dispose();
          }
        });
      }
    }
  } finally {
    console.warn = originalWarn;
    CacheBackends.file = originalFileBackend;
  }
});
