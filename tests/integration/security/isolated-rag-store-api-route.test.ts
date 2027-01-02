/**
 * The local RAG store behind API routes under `WORKER_ISOLATION_API`.
 *
 * The store persists to a file and locks a directory for every operation. A
 * project worker cannot write files, so its host runs the store inside that
 * request's project directory. These tests run real project workers.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import type { HandlerContext } from "#veryfront/types";
import { __injectDepsForTests, APIRouteHandler } from "#veryfront/routing/api/handler.ts";
import {
  __resetPoolForTests,
  __setWorkerPoolForTests,
  WorkerPool,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { ProjectWorker } from "#veryfront/security/sandbox/project-worker.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { createUploadHandler, ragStore } from "#veryfront/embedding/index.ts";
import { __resetHostRagStoresForTests } from "#veryfront/embedding/host-rag-store-executor.ts";
import {
  clearEmbeddingProviders,
  registerEmbeddingProvider,
} from "#veryfront/embedding/resolve.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { createFakeCloudRagApi } from "../../_helpers/fake-cloud-rag-api.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { fromFileUrl, join } from "#veryfront/compat/path";
import { exists, mkdir, readTextFile, realPath } from "#veryfront/platform/compat/fs.ts";

function it(name: string, fn: () => void | Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

const EMBEDDING_MODULE_URL = new URL("../../../src/embedding/index.ts", import.meta.url).href;
const REPOSITORY_ROOT = fromFileUrl(new URL("../../../", import.meta.url)).replace(/\/$/, "");
/** Framework source roots a prepared route links to in a source run. */
const FRAMEWORK_READ_ROOT_CANDIDATES = ["src", "extensions", "node_modules", "npm/node_modules"]
  .map((dir) => `${REPOSITORY_ROOT}/${dir}`);
const STORE_CONFIG = `{ model: "local/test-model", storagePath: "data/index.json" }`;
const UPLOAD_AUTH = { auth: { type: "none", allowUnauthenticated: true } } as const;

const encoder = new TextEncoder();
const handlers: APIRouteHandler[] = [];

async function existingFrameworkReadRoots(): Promise<string[]> {
  const present = await Promise.all(FRAMEWORK_READ_ROOT_CANDIDATES.map((root) => exists(root)));
  return FRAMEWORK_READ_ROOT_CANDIDATES.filter((_, index) => present[index]);
}

async function prepareSource(source: string): Promise<{ source: string; sha256: string }> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(source));
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return { source, sha256 };
}

/** A route module that owns a store, as a project's route file would. */
function storeRouteSource(storeConfig: string, exports: string): string {
  return [
    `import { createUploadHandler, ragStore } from ${JSON.stringify(EMBEDDING_MODULE_URL)};`,
    `const store = ragStore(${storeConfig});`,
    exports,
  ].join("\n");
}

const UPLOADS_ROUTE = storeRouteSource(
  STORE_CONFIG,
  `export const { GET, POST, DELETE } = createUploadHandler(store, ${
    JSON.stringify(UPLOAD_AUTH)
  });`,
);

/** Ingest one document, then report what the store lists. */
function ingestRouteSource(storeConfig: string): string {
  return storeRouteSource(
    storeConfig,
    [
      `export async function POST(request) {`,
      `  const { title } = await request.json();`,
      `  await store.ingest(title, "Body of " + title, { source: "test:" + title, type: "txt" });`,
      `  const documents = await store.listDocuments();`,
      `  return Response.json({ titles: documents.map((document) => document.title) });`,
      `}`,
      `export async function GET() {`,
      `  const documents = await store.listDocuments();`,
      `  return Response.json({ titles: documents.map((document) => document.title) });`,
      `}`,
    ].join("\n"),
  );
}

interface RouteSetup {
  projectId: string;
  projectDir: string;
  workerSource: string;
  hostModule?: Record<string, unknown>;
  /** Whether the host serves the project from its own local directory. */
  isLocalProject?: boolean;
}

async function createRouteHandler(setup: RouteSetup): Promise<{
  handler: APIRouteHandler;
  ctx: HandlerContext;
}> {
  const adapter = createMockAdapter();
  adapter.fs.files.set(`${setup.projectDir}/app/api/store/route.ts`, "export const GET = 1;");
  const prepared = await prepareSource(setup.workerSource);
  __injectDepsForTests({
    loadHandlerModule: () => Promise.resolve(setup.hostModule ?? {}),
    prepareHandlerModule: () => Promise.resolve(prepared),
  });
  const handler = new APIRouteHandler(setup.projectDir, adapter);
  handlers.push(handler);
  await handler.initialize();
  return {
    handler,
    ctx: {
      projectDir: setup.projectDir,
      adapter,
      securityConfig: null,
      isLocalProject: setup.isLocalProject ?? true,
    },
  };
}

function handleIn(
  projectId: string,
  handler: APIRouteHandler,
  ctx: HandlerContext,
  request: Request,
): Promise<Response | null> {
  return runWithCacheKeyContext(
    { projectId, mode: "preview" as const, versionId: "main" },
    () =>
      runWithExactSourceIntegrationPolicy(
        normalizeSourceIntegrationPolicy({ allow: {} }),
        () => handler.handle(request, ctx),
      ),
  );
}

const projectWorkers: ProjectWorker[] = [];

async function enableApiIsolation(): Promise<void> {
  const frameworkReadRoots = await existingFrameworkReadRoots();
  setEnv("WORKER_ISOLATION_ENABLED", "1");
  setEnv("WORKER_ISOLATION_API", "1");
  await __resetPoolForTests();
  __setWorkerPoolForTests(
    new WorkerPool({}, {
      createWorker: (options) => {
        const worker = new ProjectWorker({
          ...options,
          permissions: {
            ...options.permissions,
            read: [
              ...(Array.isArray(options.permissions.read) ? options.permissions.read : []),
              ...frameworkReadRoots,
            ],
          },
        });
        projectWorkers.push(worker);
        return worker;
      },
    }),
  );
}

async function disableApiIsolation(): Promise<void> {
  deleteEnv("WORKER_ISOLATION_ENABLED");
  deleteEnv("WORKER_ISOLATION_API");
  await __resetPoolForTests();
}

function storeRequest(method: "GET" | "POST", title?: string): Request {
  return new Request("http://localhost/api/store", {
    method,
    ...(title === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) }),
  });
}

/** Two project directories under one root, as a multi-project server has them. */
async function withTwoProjects(
  fn: (projects: { root: string; a: string; b: string }) => Promise<void>,
): Promise<void> {
  await withTempDir(async (tempDir) => {
    const root = await realPath(tempDir);
    const a = join(root, "projects", "project-a");
    const b = join(root, "projects", "project-b");
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    await fn({ root, a, b });
  });
}

async function storedTitles(projectDir: string): Promise<string[]> {
  const stored = JSON.parse(await readTextFile(join(projectDir, "data", "index.json"))) as {
    documents: Array<{ title: string }>;
  };
  return stored.documents.map((document) => document.title);
}

afterEach(async () => {
  projectWorkers.length = 0;
  clearEmbeddingProviders();
  while (handlers.length) handlers.pop()?.destroy();
  __injectDepsForTests(null);
  __resetHostRagStoresForTests();
  await disableApiIsolation();
});

describe("the local RAG store behind API routes in project workers", () => {
  it("lists uploads from an isolated upload route as on the host", async () => {
    await withTwoProjects(async ({ a }) => {
      const setup: RouteSetup = {
        projectId: "project-a",
        projectDir: a,
        workerSource: UPLOADS_ROUTE,
        hostModule: {
          ...createUploadHandler(
            ragStore({ model: "local/test-model", storagePath: "data/index.json" }),
            UPLOAD_AUTH,
          ),
        },
      };

      const host = await createRouteHandler(setup);
      const hostResponse = await handleIn("project-a", host.handler, host.ctx, storeRequest("GET"));

      await enableApiIsolation();
      const worker = await createRouteHandler(setup);
      const workerResponse = await handleIn(
        "project-a",
        worker.handler,
        worker.ctx,
        storeRequest("GET"),
      );

      assertEquals(hostResponse?.status, 200);
      assertEquals(workerResponse?.status, 200);
      assertEquals(await workerResponse?.json(), await hostResponse?.json());
    });
  });

  it("stores documents written in a project worker inside that project", async () => {
    await withTwoProjects(async ({ root, a, b }) => {
      await enableApiIsolation();
      const workerSource = ingestRouteSource(STORE_CONFIG);

      const projectA = await createRouteHandler({
        projectId: "project-a",
        projectDir: a,
        workerSource,
      });
      const written = await handleIn(
        "project-a",
        projectA.handler,
        projectA.ctx,
        storeRequest("POST", "Alpha"),
      );
      assertEquals(written?.status, 200);
      assertEquals(await written?.json(), { titles: ["Alpha"] });

      const projectB = await createRouteHandler({
        projectId: "project-b",
        projectDir: b,
        workerSource,
      });
      const listed = await handleIn(
        "project-b",
        projectB.handler,
        projectB.ctx,
        storeRequest("GET"),
      );
      assertEquals(listed?.status, 200);
      assertEquals(await listed?.json(), { titles: [] });

      assertEquals(await storedTitles(a), ["Alpha"]);
      assert(!(await exists(join(b, "data", "index.json"))), "project b must have no documents");
      assert(!(await exists(join(root, "data"))), "the store must not land in the shared root");
    });
  });

  it("refuses a store path that leaves the project", async () => {
    await withTwoProjects(async ({ root, a }) => {
      await enableApiIsolation();
      for (
        const storagePath of ["../project-b/data/index.json", join(root, "outside", "index.json")]
      ) {
        const { handler, ctx } = await createRouteHandler({
          projectId: "project-a",
          projectDir: a,
          workerSource: ingestRouteSource(
            JSON.stringify({ model: "local/test-model", storagePath }),
          ),
        });
        const response = await handleIn("project-a", handler, ctx, storeRequest("POST", "Escape"));
        assert(response !== null && response.status >= 400, `${storagePath} must be refused`);
        await response.body?.cancel();
      }

      assert(!(await exists(join(root, "projects", "project-b", "data"))));
      assert(!(await exists(join(root, "outside"))));
    });
  });

  it("offers no host store to a project that is not served from its own directory", async () => {
    await withTwoProjects(async ({ a }) => {
      await enableApiIsolation();
      // A hosted runtime can serve many projects from one base directory, so
      // that directory must never become a shared store.
      const { handler, ctx } = await createRouteHandler({
        projectId: "project-a",
        projectDir: a,
        workerSource: ingestRouteSource(STORE_CONFIG),
        isLocalProject: false,
      });

      const response = await handleIn("project-a", handler, ctx, storeRequest("POST", "Hosted"));

      assert(response !== null && response.status >= 500, "the store must be unavailable");
      await response.body?.cancel();
      assert(!(await exists(join(a, "data"))), "nothing may be written for a hosted project");
    });
  });

  it("serves each hosted project from its own cloud store, with its own token", async () => {
    await withTwoProjects(async ({ root, a }) => {
      await enableApiIsolation();
      const match = (title: string) => [{ documentId: title, title, text: `Text of ${title}` }];
      const api = createFakeCloudRagApi({
        matches: { "project-a": match("Alpha"), "project-b": match("Beta") },
      });
      const source = storeRouteSource(
        `{ storagePath: "data/index.json", contentDir: "content" }`,
        [
          `export async function POST(request) {`,
          `  const { title } = await request.json();`,
          `  const results = await store.search(title, { topK: 1 });`,
          `  return Response.json({ titles: results.map((result) => result.title) });`,
          `}`,
        ].join("\n"),
      );
      const search = async (projectSlug: string) => {
        // A hosted runtime serves every project from one base directory.
        const { handler, ctx } = await createRouteHandler({
          projectId: projectSlug,
          projectDir: a,
          workerSource: source,
          isLocalProject: false,
        });
        const response = await runWithRequestContext(
          { projectSlug, token: `token-of-${projectSlug}` },
          () => handleIn(projectSlug, handler, ctx, storeRequest("POST", "hours")),
        );
        return { status: response?.status, body: await response?.json() };
      };
      await withMockFetch(api.fetch, async () => {
        assertEquals(await search("project-a"), { status: 200, body: { titles: ["Alpha"] } });
        assertEquals(await search("project-b"), { status: 200, body: { titles: ["Beta"] } });
      });
      assertEquals(
        api.requests.filter(({ path }) => path.endsWith("/search")).map((request) => [
          request.path.split("/projects/")[1]!.split("/")[0],
          request.credential,
        ]),
        [["project-a", "token-of-project-a"], ["project-b", "token-of-project-b"]],
      );
      assert(!(await exists(join(a, "data"))) && !(await exists(join(root, "data"))));
    });
  });

  it("refuses a model that is not a cloud model for a hosted project", async () => {
    await withTwoProjects(async ({ a }) => {
      await enableApiIsolation();
      const api = createFakeCloudRagApi();
      const { handler, ctx } = await createRouteHandler({
        projectId: "project-a",
        projectDir: a,
        workerSource: ingestRouteSource(`{ model: "openai/text-embedding-3-small" }`),
        isLocalProject: false,
      });
      await withMockFetch(api.fetch, async () => {
        const response = await runWithRequestContext(
          { projectSlug: "project-a", token: "project-token" },
          () => handleIn("project-a", handler, ctx, storeRequest("POST", "Hosted")),
        );
        assert(response !== null && response.status >= 400);
        await response.body?.cancel();
      });
      assertEquals(api.requests, []);
    });
  });

  it("ends a store operation on the host when the request that started it ends", async () => {
    await withTwoProjects(async ({ a }) => {
      await enableApiIsolation();
      // The host computes embeddings for the search. While it does, the
      // request's worker is lost, which ends the request.
      const embedding = Promise.withResolvers<AbortSignal | undefined>();
      registerEmbeddingProvider("test", () =>
        ({
          specificationVersion: "v2",
          provider: "test",
          modelId: "test/demo",
          maxEmbeddingsPerCall: undefined,
          supportsParallelCalls: true,
          async doEmbed({ values, abortSignal }: { values: string[]; abortSignal?: AbortSignal }) {
            for (const worker of projectWorkers) worker.terminate();
            await new Promise((resolve) => setTimeout(resolve, 50));
            embedding.resolve(abortSignal);
            return {
              embeddings: values.map(() => [1, 0]),
              usage: { tokens: 0 },
              rawResponse: undefined,
              warnings: [],
            };
          },
        }) as never);
      const { handler, ctx } = await createRouteHandler({
        projectId: "project-a",
        projectDir: a,
        workerSource: storeRouteSource(
          `{ model: "test/demo", storagePath: "data/index.json" }`,
          [
            `export async function POST(request) {`,
            `  const { title } = await request.json();`,
            `  await store.ingest(title, "Body of " + title);`,
            `  const results = await store.search(title);`,
            `  return Response.json({ count: results.length });`,
            `}`,
          ].join("\n"),
        ),
      });

      const response = await handleIn("project-a", handler, ctx, storeRequest("POST", "Alpha"));
      await response?.body?.cancel();
      const signal = await embedding.promise;

      assert(response !== null && response.status >= 500, "the request must fail");
      assert(signal?.aborted === true, "the host operation must be told the request ended");
      const stored = JSON.parse(await readTextFile(join(a, "data", "index.json"))) as {
        chunks: Array<{ embedding: number[] }>;
      };
      assertEquals(stored.chunks.map((chunk) => chunk.embedding.length), [0]);
    });
  });

  it("keeps two projects' stores apart when routes run on the host", async () => {
    await withTwoProjects(async ({ a, b }) => {
      // One relative path, as two copies of a template would configure it.
      const hostModuleFor = () => {
        const store = ragStore({ model: "local/test-model", storagePath: "data/index.json" });
        return {
          POST: async (request: Request) => {
            const { title } = await request.json() as { title: string };
            await store.ingest(title, `Body of ${title}`);
            return Response.json({ ok: true });
          },
        };
      };

      for (
        const [projectId, projectDir, title] of [["project-a", a, "Alpha"], [
          "project-b",
          b,
          "Beta",
        ]]
      ) {
        const { handler, ctx } = await createRouteHandler({
          projectId: projectId!,
          projectDir: projectDir!,
          workerSource: "",
          hostModule: hostModuleFor(),
        });
        const response = await handleIn(projectId!, handler, ctx, storeRequest("POST", title));
        assertEquals(response?.status, 200);
        await response?.body?.cancel();
      }

      assertEquals(await storedTitles(a), ["Alpha"]);
      assertEquals(await storedTitles(b), ["Beta"]);
    });
  });
});
