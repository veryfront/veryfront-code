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
import type { BootstrapResult } from "#veryfront/server/bootstrap.ts";
import { startProductionServerWithDependencies } from "#veryfront/server/production-server.ts";

const limited = Deno.args[0] === "limited";
const PINNED = "10000000-1000-4000-8000-10000000000a";
const OTHER = "20000000-2000-4000-8000-20000000000b";
const LINKED_ENVIRONMENT = "30000000-3000-4000-8000-30000000000c";
const UNLINKED_ENVIRONMENT = "40000000-4000-4000-8000-40000000000d";
const MARKER = "__evaluatedFor";

const control = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  () => Response.json({ data: [] }, { headers: { connection: "close" } }),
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
Object.assign(adapter.fs, {
  isMultiProjectMode: () => true,
  runWithContext: (
    _slug: string,
    _token: string,
    operation: () => Promise<unknown>,
    projectId: string,
    options: { releaseId: string },
  ) => {
    entered.push(projectId);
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
const start = () =>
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
  }, { bootstrap: () => Promise.reject(new Error("Unexpected bootstrap")) });

async function get(path: string, project?: string, environment?: string) {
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
  assertEquals(entered, []);
  assertEquals(Reflect.get(globalThis, MARKER), undefined);
  assertEquals((await get("/healthz")).status, 200);
} else {
  assertEquals((await hello(OTHER, UNLINKED_ENVIRONMENT)).body, "served");
}

// The pinned project in any environment, and a second project linked to this server.
assertEquals((await hello(PINNED, UNLINKED_ENVIRONMENT)).body, "served");
assertEquals((await hello(OTHER, LINKED_ENVIRONMENT)).body, "served");
assert(entered.includes(PINNED) && entered.includes(OTHER));
assert(Reflect.get(globalThis, MARKER) > 0);

await server.stop();
await control.shutdown();
// Runtime caches keep unrelated timers alive after the last request.
Deno.exit(0);
