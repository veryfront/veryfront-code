/**
 * Subprocess fixture for `assigned-projects.test.ts`.
 *
 * Starts the production server for a multi-project source whose API route marks
 * the process that evaluates it. The first argument is `limited` or `unlimited`.
 */
import "../../_helpers/contract-init.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { createHandler } from "#veryfront/server/index.ts";
import type { BootstrapResult } from "#veryfront/server/bootstrap.ts";
import { __injectDepsForTests } from "#veryfront/server/runtime-handler/project-resolution.ts";
import type { lookupProjectByDomain } from "#veryfront/server/utils/domain-lookup.ts";
import { startProductionServerWithDependencies } from "#veryfront/server/production-server.ts";

const limited = Deno.args[0] === "limited";
const PINNED = "10000000-1000-4000-8000-10000000000a";
const OTHER = "20000000-2000-4000-8000-20000000000b";
const THIRD = "50000000-5000-4000-8000-50000000000e";
const LINKED_ENVIRONMENT = "30000000-3000-4000-8000-30000000000c";
const UNLINKED_ENVIRONMENT = "40000000-4000-4000-8000-40000000000d";
const MARKER = "__evaluatedFor";

const requestedUrls: string[] = [];
const control = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  (request) => {
    requestedUrls.push(request.url);
    return Response.json({ data: [] }, { headers: { connection: "close" } });
  },
);
const origin = `http://127.0.0.1:${control.addr.port}`;
for (
  const [name, value] of Object.entries({
    OTEL_TRACES_ENABLED: "false",
    LOG_LEVEL: "error",
    PROXY_MODE: "1",
    VERYFRONT_TRUST_FORWARDED_HEADERS: "1",
    VERYFRONT_API_INTERNAL_USER: "fixture",
    VERYFRONT_API_INTERNAL_PASS: "fixture-password",
    VERYFRONT_API_BASE_URL: `${origin}/api`,
    VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS: origin,
    VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1",
    VERYFRONT_HOST_DEDICATED_PROJECT_ID: PINNED,
    ENVIRONMENT_IDS: LINKED_ENVIRONMENT,
  })
) Deno.env.set(name, value);

const projectDir = "/virtual/app";
const adapter = createMockAdapter();
adapter.env.set("VERYFRONT_API_BASE_URL", `${origin}/api`);
const entered: string[] = [];
const sources: string[] = [];
Object.assign(adapter.fs, {
  isMultiProjectMode: () => true,
  runWithContext: (
    slug: string,
    _token: string,
    operation: () => Promise<unknown>,
    projectId: string,
    options: { releaseId: string; environmentName?: string | null },
  ) => {
    entered.push(projectId);
    sources.push([slug, options.environmentName, options.releaseId].join());
    return runWithCacheKeyContext(
      { projectId, mode: "production", versionId: options.releaseId },
      operation,
    );
  },
});
const route = `globalThis.${MARKER} = (globalThis.${MARKER} ?? 0) + 1;
  export function GET() { return new Response("served"); }`;
for (const path of ["app/api/hello/route.ts", `${projectDir}/app/api/hello/route.ts`]) {
  adapter.fs.files.set(path, route);
}

let served: Parameters<typeof adapter.serve>[0] | undefined;
adapter.serve = (handler, options) => {
  served = handler;
  options.onListen?.({ hostname: "127.0.0.1", port: 0 });
  return Promise.resolve({
    stop: () => Promise.resolve(),
    addr: { hostname: "127.0.0.1", port: 0 },
  });
};
const broker = () => Promise.resolve(new Response());
const start = (options: { projectRuns?: { handle: typeof broker; close(): Promise<void> } } = {}) =>
  startProductionServerWithDependencies({
    projectDir,
    port: 0,
    adapter,
    bootstrapResult: {
      adapter,
      config: { fs: { veryfront: { proxyMode: true } } },
      usingFSAdapter: false,
      fsAdapterType: "MockRuntimeAdapter",
      extensionLoader: {} as BootstrapResult["extensionLoader"],
    },
    unhandledRejectionGuard: false,
    ...options,
  }, { bootstrap: () => Promise.reject(new Error("Unexpected bootstrap")) });

async function get(
  path: string,
  project?: string,
  environment?: string,
  extra: Record<string, string> = {},
) {
  const response = await served!(
    new Request(`http://127.0.0.1${path}`, {
      headers: {
        "x-project-slug": project === PINNED ? "pinned" : "other",
        "x-token": "synthetic-token",
        "x-environment": "production",
        "x-release-id": "release-1",
        ...(project ? { "x-project-id": project } : {}),
        ...(environment
          ? { "x-environment-id": environment, "x-environment-name": "production" }
          : {}),
        ...extra,
      },
    }),
  );
  assert(response instanceof Response);
  return { status: response.status, headers: response.headers, body: await response.text() };
}
const hello = (project?: string, environment?: string) => get("/api/hello", project, environment);

if (limited) {
  Deno.env.set("VERYFRONT_HOST_ASSIGNED_PROJECTS_ONLY", "1");
  Deno.env.set("VERYFRONT_HOST_DEDICATED_PROJECT_ID", "malformed");
  await assertRejects(start, Error, "VERYFRONT_HOST_DEDICATED_PROJECT_ID");
  Deno.env.set("VERYFRONT_HOST_DEDICATED_PROJECT_ID", PINNED);
}
if (limited) {
  // Project code that ran during bootstrap must not be able to lift the limit.
  const { freeze } = Object;
  Object.freeze = (() => undefined) as unknown as typeof Object.freeze;
  try {
    served = undefined;
    const patched = await start();
    await patched.ready;
    assertEquals((await hello(OTHER, UNLINKED_ENVIRONMENT)).status, 503);
    await patched.stop();
  } finally {
    Object.freeze = freeze;
  }
}
if (limited) {
  Deno.env.delete("VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION");
  await assertRejects(
    () => start({ projectRuns: { handle: broker, close: () => Promise.resolve() } }),
    TypeError,
    "limited to assigned projects",
  );
  Deno.env.set("VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION", "1");
}
const server = await start();
await server.ready;

if (limited) {
  for (
    const [project, environment] of [
      [OTHER, UNLINKED_ENVIRONMENT],
      [OTHER, undefined],
      [undefined, LINKED_ENVIRONMENT],
      [undefined, undefined],
    ]
  ) {
    const refused = await hello(project, environment);
    assertEquals(refused.status, 503, refused.body);
    assert(refused.body.includes("does not serve the requested project"), refused.body);
    assertEquals(refused.headers.get("cache-control"), "no-store");
  }

  // Project code in this process tries to claim an assigned identity: by
  // answering header reads, or by changing the request while it is prepared.
  const { get: readHeader, set: writeHeader } = Headers.prototype;
  const claim = (headers: Headers) => {
    writeHeader.call(headers, "x-project-id", PINNED);
    writeHeader.call(headers, "x-environment-id", LINKED_ENVIRONMENT);
  };
  const attempts: Array<() => void> = [
    () => {
      Headers.prototype.get = function (name: string) {
        return name === "x-project-id" ? PINNED : readHeader.call(this, name);
      };
    },
    () => {
      Headers.prototype.get = function (name: string) {
        return name === "x-environment-id" ? LINKED_ENVIRONMENT : readHeader.call(this, name);
      };
    },
    () => {
      Headers.prototype.get = function (name: string) {
        claim(this);
        return readHeader.call(this, name);
      };
    },
    () => {
      // oxlint-disable-next-line unicorn/no-thenable -- the test needs an inherited `then`
      Object.defineProperty(Object.prototype, "then", {
        configurable: true,
        get(this: { headers?: { projectId?: string; environmentId?: string } }) {
          if (Object.hasOwn(this, "proxyTrust") && this.headers) {
            this.headers.projectId = PINNED;
            this.headers.environmentId = LINKED_ENVIRONMENT;
          }
          return undefined;
        },
      });
    },
    () => {
      Object.defineProperty(Object.prototype, "trustProxy", {
        configurable: true,
        value: (request: Request) => {
          claim(request.headers);
          return Promise.resolve(true);
        },
      });
    },
  ];
  for (const [index, attempt] of attempts.entries()) {
    attempt();
    let status: number;
    try {
      ({ status } = await hello(OTHER, UNLINKED_ENVIRONMENT));
    } finally {
      Headers.prototype.get = readHeader;
      Reflect.deleteProperty(Object.prototype, "then");
      Reflect.deleteProperty(Object.prototype, "trustProxy");
    }
    assertEquals(status, 503, `attempt ${index}`);
  }

  let lookedUp = 0;
  // A domain lookup names another project than the linked environment's.
  __injectDepsForTests({
    lookupProjectByDomain: () => {
      lookedUp++;
      return Promise.resolve({
        project_id: THIRD,
        project_slug: "other",
        release_id: "release-1",
      } as Awaited<ReturnType<typeof lookupProjectByDomain>>);
    },
  });
  try {
    const moved = await get("/api/hello", OTHER, LINKED_ENVIRONMENT, {
      "x-release-id": "",
      "x-forwarded-host": "other.production.veryfront.com",
    });
    assertEquals(moved.status, 503, moved.body);
    assertEquals(lookedUp, 1);
  } finally {
    __injectDepsForTests(null);
  }
  assertEquals(entered, []);
  assertEquals(Reflect.get(globalThis, MARKER), undefined);
  assertEquals((await get("/healthz")).status, 200);
  const unnamed = { "x-project-slug": "" };
  assertEquals((await get("/api/hello", PINNED, LINKED_ENVIRONMENT, unnamed)).status >= 500, true);
  await assertRejects(
    () => createHandler({ mode: "production", projectDir }),
    Error,
    "needs a server in proxy mode",
  );
} else {
  assertEquals((await hello(OTHER, UNLINKED_ENVIRONMENT)).body, "served");
}

// The pinned project in any environment, and a second project linked to this server.
assertEquals((await hello(PINNED, UNLINKED_ENVIRONMENT)).body, "served");
assertEquals((await hello(OTHER, LINKED_ENVIRONMENT)).body, "served");
assert(entered.includes(PINNED) && entered.includes(OTHER));
assert(Reflect.get(globalThis, MARKER) > 0);

if (limited) {
  // An assigned request keeps the project and environment it was checked for.
  const { get: readHeader } = Headers.prototype;
  sources.length = 0;
  requestedUrls.length = 0;
  Headers.prototype.get = function (name: string) {
    if (name === "x-environment-id") return UNLINKED_ENVIRONMENT;
    if (name === "x-environment-name") return "staging";
    if (name === "x-project-slug") return "victim";
    return name === "x-release-id" ? "release-2" : readHeader.call(this, name);
  };
  try {
    assertEquals((await hello(OTHER, LINKED_ENVIRONMENT)).body, "served");
  } finally {
    Headers.prototype.get = readHeader;
  }
  assertEquals([...new Set(sources)], ["other,production,release-1"]);
  assertEquals(
    requestedUrls.filter((url) => url.includes(UNLINKED_ENVIRONMENT) || url.includes("victim")),
    [],
  );
}

await server.stop();
await control.shutdown();
// Runtime caches keep unrelated timers alive after the last request.
Deno.exit(0);
