/**
 * Subprocess fixture for `cache-storage.test.ts`.
 *
 * Starts the production server for a source with a page and an API route that
 * use the Cache API. The first argument is `proxy` for a server behind a proxy
 * that names the project, or `local` for one that finds projects in folders.
 */
import "../../_helpers/contract-init.ts";
import { registerTailwindExtension } from "#veryfront/html/styles-builder/__tests__/css-processor-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { runWithCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import type { BootstrapResult } from "#veryfront/server/bootstrap.ts";
import { claimCacheSpaces } from "#veryfront/security/cache-storage.ts";
import { startProductionServerWithDependencies } from "#veryfront/server/production-server.ts";

const cacheSpaces = claimCacheSpaces();
const viaProxy = Deno.args[0] === "proxy";
const FIRST = "10000000-1000-4000-8000-10000000000a";
const SECOND = "20000000-2000-4000-8000-20000000000b";
const LIVE = "30000000-3000-4000-8000-30000000000c";
// The caches stay on this computer, so each run uses another name.
const NAME = `visits-${crypto.randomUUID()}`;
const TRIAL = "40000000-4000-4000-8000-40000000000d";

const control = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen() {} },
  () => Response.json({ data: [] }, { headers: { connection: "close" } }),
);
const origin = `http://127.0.0.1:${control.addr.port}`;
for (
  const [name, value] of Object.entries({
    OTEL_TRACES_ENABLED: "false",
    LOG_LEVEL: "error",
    VERYFRONT_API_BASE_URL: `${origin}/api`,
    ...(viaProxy
      ? {
        PROXY_MODE: "1",
        VERYFRONT_TRUST_FORWARDED_HEADERS: "1",
        VERYFRONT_API_INTERNAL_USER: "fixture",
        VERYFRONT_API_INTERNAL_PASS: "fixture-password",
        VERYFRONT_HOST_ALLOWED_INTERNAL_PROVIDER_ORIGINS: origin,
        VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1",
      }
      : {}),
  })
) Deno.env.set(name, value);

const projectDir = await Deno.makeTempDir({ prefix: "cache-storage-" });
const real = await runtime.get();
const adapter = viaProxy ? createMockAdapter() : real;
adapter.env.set("VERYFRONT_API_BASE_URL", `${origin}/api`);
if (viaProxy) {
  Object.assign(adapter.fs, {
    isMultiProjectMode: () => true,
    runWithContext: (
      _slug: string,
      _token: string,
      operation: () => Promise<unknown>,
      projectId: string,
      _options: unknown,
    ) =>
      runWithCacheKeyContext(
        { projectId, mode: "production", versionId: "release-1" },
        operation,
      ),
  });
}

const files: Record<string, string> = {
  "lib/visit.ts": `const address = "https://example.com/visits";
export async function countVisit() {
  const cache = await caches.open("${NAME}");
  const visits = Number(await (await cache.match(address))?.text() ?? 0) + 1;
  await cache.put(address, new Response(String(visits)));
  return "[visit " + visits + "]";
}`,
  "app/layout.tsx": `export default function Layout({ children }) {
  return <html lang="en"><body>{children}</body></html>;
}`,
  "app/visit/page.tsx": `import { countVisit } from "../../lib/visit.ts";
export default async function Page() { return <p>{await countVisit()}</p>; }`,
  "app/api/stream/route.ts": `import { countVisit } from "../../../lib/visit.ts";
export function GET() {
  async function* parts() { yield new TextEncoder().encode(await countVisit()); }
  return new Response(ReadableStream.from(parts()));
}`,
  "app/api/visit/route.ts": `import { countVisit } from "../../../lib/visit.ts";
export async function GET() { return new Response(await countVisit()); }`,
};
const secondDir = `${projectDir}/projects/second`;
for (const [path, content] of Object.entries(files)) {
  if (viaProxy) {
    for (const file of [path, `${projectDir}/${path}`]) await adapter.fs.writeFile(file, content);
    continue;
  }
  for (const folder of [projectDir, secondDir]) {
    const file = `${folder}/${path}`;
    await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(file, content);
  }
}
if (viaProxy) {
  await adapter.fs.writeFile(`${projectDir}/dist/_veryfront/README.txt`, "No built files");
}

let address = "";
const serve = real.serve.bind(real);
adapter.serve = (handler, options) =>
  serve(handler, {
    ...options,
    hostname: "127.0.0.1",
    onListen(params) {
      address = `http://127.0.0.1:${params.port}`;
      options?.onListen?.(params);
    },
  });
const server = await startProductionServerWithDependencies({
  projectDir,
  port: 0,
  adapter,
  defaultEnvironment: "production",
  ...(viaProxy ? {} : {
    localProjects: { second: secondDir },
  }),
  bootstrapResult: {
    adapter,
    config: viaProxy ? { fs: { veryfront: { proxyMode: true } } } : {},
    usingFSAdapter: false,
    fsAdapterType: "none",
    extensionLoader: {} as BootstrapResult["extensionLoader"],
  },
  unhandledRejectionGuard: false,
}, { bootstrap: () => Promise.reject(new Error("Unexpected bootstrap")) });
await server.ready;
await registerTailwindExtension();

/** Opens an address and returns the number of the visit that it shows. */
async function visit(path: string, project: string, environment = LIVE) {
  const slug = project === FIRST ? "first" : "second";
  const headers: Record<string, string> = viaProxy
    ? {
      "x-project-slug": slug,
      "x-project-id": project,
      "x-token": "synthetic-token",
      "x-environment": "production",
      "x-release-id": "release-1",
      "x-environment-id": environment,
      "x-environment-name": environment === LIVE ? "live" : "trial",
    }
    : {};
  const origin = viaProxy || project === FIRST
    ? address
    : address.replace("127.0.0.1", "second.localhost");
  const response = await fetch(`${origin}${path}?fresh=${crypto.randomUUID()}`, { headers });
  const body = await response.text();
  assertEquals(response.status, 200, body.slice(0, 2000));
  return Number(body.match(/\[visit (\d+)\]/)?.[1]);
}

const PAGE = "/visit";
const others: Array<[string, string]> = viaProxy ? [[SECOND, LIVE], [FIRST, TRIAL]] : [
  [SECOND, LIVE],
];
for (const [project, environment] of [[FIRST, LIVE] as [string, string], ...others]) {
  // A page and the routes of one project share their caches.
  assertEquals(await visit(PAGE, project, environment), 1);
  assertEquals(await visit(PAGE, project, environment), 2);
  assertEquals(await visit("/api/visit", project, environment), 3);
  assertEquals(await visit("/api/stream", project, environment), 4);
}
assertEquals(await visit(PAGE, FIRST), 5);

await server.stop();
cacheSpaces.restoreForTests();
for (const name of await caches.keys()) {
  if (name.endsWith(NAME)) await caches.delete(name);
}
await control.shutdown();
await Deno.remove(projectDir, { recursive: true });
// Runtime caches keep unrelated timers alive after the last request.
Deno.exit(0);
