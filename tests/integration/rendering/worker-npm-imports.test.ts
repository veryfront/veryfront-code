import "#veryfront/schemas/_test-setup.ts";
/**
 * npm imports in worker builds.
 *
 * A project worker imports its module from source the host prepared, with no
 * network and no module loading of its own, so every dependency has to be
 * linked into that source. Each case here imports a package by one specifier
 * form and calls it inside the worker, once from a page's `getServerData` and
 * once from an API route.
 *
 * The package registry is stubbed. The stubbed package reads a property by a
 * computed key, as ordinary published packages do, which the static
 * dynamic-code check rejects in a project's own source.
 *
 * @module tests/integration/rendering/worker-npm-imports
 */

import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it as bddIt } from "#veryfront/testing/bdd.ts";
import { createLockfileManager } from "#veryfront/utils";
import { join } from "#veryfront/compat/path";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { normalizeSourceIntegrationPolicy } from "#veryfront/integrations/source-policy.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import { prepareHandlerModule } from "#veryfront/routing/api/module-loader/loader.ts";
import {
  __setDependencyStoreForTests,
  createDependencyStore,
} from "#veryfront/transforms/dependency-store/index.ts";
import { DEFAULT_REACT_VERSION } from "#veryfront/transforms/import-rewriter/url-builder.ts";
import { executeAppRoute } from "#veryfront/routing/api/route-executor.ts";
import {
  RenderPipeline,
  type RenderPipelineConfig,
} from "#veryfront/rendering/orchestrator/pipeline.ts";

function it(name: string, fn: () => void | Promise<void>): void {
  // Project workers are Deno Workers.
  bddIt(name, { ignore: !isDeno }, fn);
}

const ISOLATION_FLAGS = ["WORKER_ISOLATION_ENABLED", "WORKER_ISOLATION_DATA"] as const;
/** The zod version the repository locks, so the worker resolves it without the network. */
function lockedZodVersion(): string {
  const lock = Deno.readTextFileSync(new URL("../../../deno.lock", import.meta.url));
  const version = /"npm:zod@(\d+\.\d+\.\d+)":/.exec(lock)?.[1];
  if (!version) throw new Error("deno.lock does not pin an exact zod version");
  return version;
}
const PACKAGE = "remark-gfm";
const VERSION = "4.0.1";

/** What the registry serves for the package: a computed read, then a marker. */
const PACKAGE_BUNDLE = `
const table = { marker: "${PACKAGE}@${VERSION}" };
function read(record, key) { return record[key]; }
export default function remarkGfm() { return read(table, "marker"); }
`;

interface Registry {
  readonly fetch: typeof globalThis.fetch;
  readonly requests: string[];
}

/**
 * A stand-in for the package registry. Each package has an entry module and
 * the bundle that entry names, as esm.sh serves them.
 */
/**
 * A package's module. A function gets the packages the request asked the
 * registry to leave external, and answers as the registry does: an external
 * package is imported by name, any other dependency by its registry path.
 */
type RegistryBundle = string | ((external: ReadonlySet<string>) => string);

function createRegistry(
  bundles: Record<string, RegistryBundle> = { [`${PACKAGE}@${VERSION}`]: PACKAGE_BUNDLE },
  options: { reachable?: () => boolean } = {},
): Registry {
  const requests: string[] = [];
  const fetch = ((input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(url.href);
    if (options.reachable?.() === false) return Promise.reject(new TypeError("network down"));
    const pathname = decodeURIComponent(url.pathname);
    const ids = Object.keys(bundles);
    // An exact version is served as asked; a range or a bare name gets the
    // first version listed.
    const id = ids.find((candidate) => pathname.startsWith(`/${candidate}`)) ??
      ids.find((candidate) => {
        const name = candidate.slice(0, candidate.lastIndexOf("@"));
        return pathname === `/${name}` || pathname.startsWith(`/${name}@`);
      });
    if (url.hostname !== "esm.sh" || id === undefined) {
      return Promise.resolve(new Response("not found", { status: 404 }));
    }
    const headers = { "content-type": "application/javascript; charset=utf-8" };
    const bundle = bundles[id]!;
    const bundlePath = `/${id}/node/bundle.mjs`;
    if (typeof bundle === "function") {
      const external = new Set((url.searchParams.get("external") ?? "").split(","));
      return Promise.resolve(
        new Response(bundle(external), { headers: { ...headers, "x-esm-path": bundlePath } }),
      );
    }
    if (pathname.endsWith(".mjs")) {
      return Promise.resolve(new Response(bundle, { headers }));
    }
    return Promise.resolve(
      new Response(
        `/* esm.sh - ${id} */\nexport * from "${bundlePath}";\n` +
          (bundle.includes("export default") ? `export { default } from "${bundlePath}";\n` : ""),
        { headers: { ...headers, "x-esm-path": bundlePath } },
      ),
    );
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

interface ImportForm {
  readonly name: string;
  readonly specifier: string;
  readonly files?: Record<string, string>;
}

const IMPORT_FORMS: readonly ImportForm[] = [
  { name: "an inline version", specifier: `${PACKAGE}@${VERSION}` },
  { name: "a bare name the project does not declare", specifier: PACKAGE },
  {
    name: "a name declared in package.json with no node_modules",
    specifier: PACKAGE,
    files: {
      "package.json": JSON.stringify({ dependencies: { [PACKAGE]: `^${VERSION}` } }),
    },
  },
  { name: "an npm: specifier", specifier: `npm:${PACKAGE}@${VERSION}` },
  { name: "an esm.sh URL", specifier: `https://esm.sh/${PACKAGE}@${VERSION}` },
  {
    name: "an import map entry for an esm.sh URL",
    specifier: "gfm",
    files: {
      "deno.json": JSON.stringify({
        imports: { gfm: `https://esm.sh/${PACKAGE}@${VERSION}` },
      }),
    },
  },
];

async function writeProject(files: Record<string, string>): Promise<string> {
  const projectDir = await Deno.realPath(await makeTempDir({ prefix: "worker-npm-imports-" }));
  for (const [relative, source] of Object.entries(files)) {
    const path = join(projectDir, relative);
    await Deno.mkdir(join(path, ".."), { recursive: true });
    await Deno.writeTextFile(path, source);
  }
  return projectDir;
}

function createPipeline(projectDir: string): RenderPipeline {
  const config: RenderPipelineConfig = {
    pageResolver: {} as RenderPipelineConfig["pageResolver"],
    cacheCoordinator: {} as RenderPipelineConfig["cacheCoordinator"],
    pageRenderer: {} as RenderPipelineConfig["pageRenderer"],
    layoutOrchestrator: {} as RenderPipelineConfig["layoutOrchestrator"],
    ssrOrchestrator: {} as RenderPipelineConfig["ssrOrchestrator"],
    adapter: denoAdapter,
    mode: "production",
    projectDir,
    projectId: "project-a",
    isLocalProject: true,
  };
  return new RenderPipeline(config);
}

function resolvePageData(projectDir: string): Promise<{ pageProps: Record<string, unknown> }> {
  const url = new URL("http://localhost/");
  return runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () =>
      // deno-lint-ignore no-explicit-any
      (createPipeline(projectDir) as any).resolveDataFetching(
        "",
        join(projectDir, "pages", "index.tsx"),
        [],
        { url, request: new Request(url), dependencyPinningCacheKey: "off" },
      ),
  );
}

async function callRoute(projectDir: string): Promise<Response> {
  const modulePath = join(projectDir, "pages", "api", "dep.ts");
  const prepared = await prepareHandlerModule({
    projectDir,
    modulePath,
    adapter: denoAdapter,
    config: undefined,
  });
  return await runWithExactSourceIntegrationPolicy(
    normalizeSourceIntegrationPolicy({ allow: {} }),
    () =>
      executeAppRoute(
        {},
        new Request("http://localhost/api/dep"),
        { route: { pattern: "/api/dep", page: modulePath }, params: {} },
        "/api/dep",
        denoAdapter,
        {
          modulePath,
          projectDir,
          isLocalProject: false,
          preparedModule: prepared,
          executionScopeId: `worker-npm-imports-${crypto.randomUUID()}`,
        },
      ),
  );
}

function pageSource(specifier: string): string {
  return `import remarkGfm from ${JSON.stringify(specifier)};
export function getServerData() {
  return { props: { marker: remarkGfm() } };
}
export default function Page() {
  return <main>page</main>;
}
`;
}

function routeSource(specifier: string): string {
  return `import remarkGfm from ${JSON.stringify(specifier)};
export function GET() {
  return new Response(remarkGfm());
}
`;
}

describe("npm imports in worker builds", () => {
  beforeEach(async () => {
    // The store is durable, so each case starts on an empty directory.
    __setDependencyStoreForTests(
      createDependencyStore({ directory: await makeTempDir({ prefix: "dependency-store-" }) }),
    );
  });

  afterEach(async () => {
    for (const name of ISOLATION_FLAGS) Deno.env.delete(name);
    await __resetPoolForTests();
    __setDependencyStoreForTests();
  });

  for (const form of IMPORT_FORMS) {
    it(`getServerData calls a package imported by ${form.name}`, async () => {
      Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
      Deno.env.set("WORKER_ISOLATION_DATA", "1");
      await __resetPoolForTests();
      const projectDir = await writeProject({
        ...form.files,
        "pages/index.tsx": pageSource(form.specifier),
      });

      const resolution = await withMockFetch(
        createRegistry().fetch,
        () => resolvePageData(projectDir),
      );

      assertEquals(resolution.pageProps, { marker: `${PACKAGE}@${VERSION}` });
    });

    it(`an API route calls a package imported by ${form.name}`, async () => {
      await __resetPoolForTests();
      const projectDir = await writeProject({
        ...form.files,
        "pages/api/dep.ts": routeSource(form.specifier),
      });

      const response = await withMockFetch(createRegistry().fetch, () => callRoute(projectDir));

      assertEquals(await response.text(), `${PACKAGE}@${VERSION}`);
      assertEquals(response.status, 200);
    });
  }

  it("keeps the dynamic-code check on the project's own source", async () => {
    await __resetPoolForTests();
    const projectDir = await writeProject({
      "pages/api/dep.ts": `import remarkGfm from "${PACKAGE}@${VERSION}";
const table = { marker: "own" };
function read(record: Record<string, string>, key: string) { return record[key]; }
export function GET() {
  return new Response(remarkGfm() + read(table, "marker"));
}
`,
    });

    await assertRejects(
      () => withMockFetch(createRegistry().fetch, () => callRoute(projectDir)),
      Error,
      "dynamic code generation",
    );
  });

  it("fetches a dependency once for every project that imports it", async () => {
    await __resetPoolForTests();
    const first = createRegistry();
    const second = createRegistry();
    const source = { "pages/api/dep.ts": routeSource(`${PACKAGE}@${VERSION}`) };

    await withMockFetch(first.fetch, async () => callRoute(await writeProject(source)));
    const response = await withMockFetch(
      second.fetch,
      async () => callRoute(await writeProject(source)),
    );

    assertEquals(first.requests.length, 2, "the entry module and the bundle it names");
    assertEquals(second.requests, []);
    assertEquals(await response.text(), `${PACKAGE}@${VERSION}`);
  });

  it("fails the build when the registry is unreachable on first use, then recovers", async () => {
    await __resetPoolForTests();
    let reachable = false;
    const registry = createRegistry(undefined, { reachable: () => reachable });
    const projectDir = await writeProject({
      "pages/api/dep.ts": routeSource(`${PACKAGE}@${VERSION}`),
    });

    await withMockFetch(registry.fetch, async () => {
      await assertRejects(
        () => callRoute(projectDir),
        Error,
        `Dependency ${PACKAGE}@${VERSION} is not in the dependency store and its build source is unreachable`,
      );
      reachable = true;
      assertEquals(await (await callRoute(projectDir)).text(), `${PACKAGE}@${VERSION}`);
    });
  });

  it("links every dependency of a route to one React", async () => {
    await __resetPoolForTests();
    const usesReact = (name: string) =>
      `import { identity } from "react";\nexport const ${name} = identity;\n`;
    const registry = createRegistry({
      "uses-react-a@1.0.0": usesReact("a"),
      "uses-react-b@2.0.0": usesReact("b"),
      [`react@${DEFAULT_REACT_VERSION}`]: `export const identity = { react: true };\n`,
    });
    const projectDir = await writeProject({
      "pages/api/dep.ts": `import { a } from "uses-react-a@1.0.0";
import { b } from "uses-react-b@2.0.0";
import { identity } from "react";
export function GET() {
  return new Response(String(a === b && b === identity && identity.react));
}
`,
    });

    const response = await withMockFetch(registry.fetch, () => callRoute(projectDir));

    assertEquals(await response.text(), "true");
    assertEquals(
      registry.requests.filter((url) => url.includes("/react@")).length,
      2,
      "React is fetched once: its entry module and its bundle",
    );
  });

  it("links an esm.sh URL at the version the project's lockfile pins", async () => {
    await __resetPoolForTests();
    const marker = (version: string) => `export const version = "${version}";\n`;
    const registry = createRegistry({
      [`${PACKAGE}@5.0.0`]: marker("5.0.0"),
      [`${PACKAGE}@${VERSION}`]: marker(VERSION),
    });
    const projectDir = await writeProject({
      "pages/api/dep.ts": `import { version } from "https://esm.sh/${PACKAGE}";
export function GET() {
  return new Response(version);
}
`,
    });
    const lockfile = createLockfileManager(projectDir);
    await lockfile.set(`https://esm.sh/${PACKAGE}`, {
      resolved: `https://esm.sh/${PACKAGE}@${VERSION}`,
      integrity: "sha256-unused",
      fetchedAt: new Date(0).toISOString(),
    });
    await lockfile.flush();

    const response = await withMockFetch(registry.fetch, () => callRoute(projectDir));

    assertEquals(await response.text(), VERSION);
  });

  it("gives a mapped import and a direct import of one package the same module", async () => {
    await __resetPoolForTests();
    const url = `https://esm.sh/${PACKAGE}@${VERSION}`;
    const registry = createRegistry({
      // The license comment is kept by the bundler, after the module's exports.
      [`${PACKAGE}@${VERSION}`]:
        `/*! @license test */\nexport const token = {};\nexport default token;\n`,
    });
    const projectDir = await writeProject({
      "deno.json": JSON.stringify({ imports: { gfm: url } }),
      "pages/api/dep.ts": `import mapped, { token as mappedToken } from "gfm";
import direct, { token as directToken } from "${url}";
export function GET() {
  return new Response(String(mapped === direct && mappedToken === directToken));
}
`,
    });

    const response = await withMockFetch(registry.fetch, () => callRoute(projectDir));

    assertEquals(await response.text(), "true");
  });

  it("keeps a dependency module's own URL in import.meta.url", async () => {
    await __resetPoolForTests();
    const registry = createRegistry({
      [`${PACKAGE}@${VERSION}`]: `export const where = import.meta.url;\n`,
    });
    const projectDir = await writeProject({
      "pages/api/dep.ts": `import { where } from "${PACKAGE}@${VERSION}";
export function GET() {
  return new Response(where);
}
`,
    });

    const response = await withMockFetch(registry.fetch, () => callRoute(projectDir));

    assertEquals(await response.text(), `https://esm.sh/${PACKAGE}@${VERSION}/node/bundle.mjs`);
  });

  it("resolves a package's own nested dependency from the project, not the registry", async () => {
    await __resetPoolForTests();
    const registry = createRegistry({});
    const projectDir = await writeProject({
      "node_modules/outer/package.json": JSON.stringify({
        name: "outer",
        version: "1.0.0",
        type: "module",
        main: "index.js",
      }),
      "node_modules/outer/index.js":
        `import { inner } from "inner";\nexport const outer = inner;\n`,
      "node_modules/outer/node_modules/inner/package.json": JSON.stringify({
        name: "inner",
        version: "1.0.0",
        type: "module",
        main: "index.js",
      }),
      "node_modules/outer/node_modules/inner/index.js": `export const inner = "nested";\n`,
      "pages/api/dep.ts": `import { outer } from "outer";
const marker = /force-bundle/;
export function GET() {
  return new Response(outer + marker.source.length);
}
`,
    });

    const response = await withMockFetch(registry.fetch, () => callRoute(projectDir));

    assertEquals(await response.text(), "nested12");
    assertEquals(registry.requests, []);
  });

  it("leaves a tsconfig path alias to the project", async () => {
    await __resetPoolForTests();
    const registry = createRegistry({});
    const projectDir = await writeProject({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "~/*": ["./*"] } },
      }),
      "lib/db.ts": `export const db = "project";\n`,
      "lib/cache.ts": `export const cache = "source";\n`,
      "pages/api/dep.ts": `import { db } from "~/lib/db.ts";
import { cache } from "lib/cache.ts";
export function GET() {
  return new Response(db + cache);
}
`,
    });

    const response = await withMockFetch(registry.fetch, () => callRoute(projectDir));

    assertEquals(await response.text(), "projectsource");
    assertEquals(registry.requests, []);
  });

  it("refuses a stored module that imports a restricted built-in module", async () => {
    await __resetPoolForTests();
    const registry = createRegistry({
      [`${PACKAGE}@${VERSION}`]:
        `import vm from "node:vm";\nexport const run = vm.runInNewContext;\n`,
    });
    const projectDir = await writeProject({
      "pages/api/dep.ts": `import { run } from "${PACKAGE}@${VERSION}";
export function GET() {
  return new Response(typeof run);
}
`,
    });

    await assertRejects(
      () => withMockFetch(registry.fetch, () => callRoute(projectDir)),
      Error,
      `importing "node:vm"`,
    );
  });

  it("refuses that import in a project that has an import map", async () => {
    await __resetPoolForTests();
    const registry = createRegistry({
      [`${PACKAGE}@${VERSION}`]:
        `import vm from "node:vm";\nexport const run = vm.runInNewContext;\n`,
    });
    const projectDir = await writeProject({
      "deno.json": JSON.stringify({ imports: { "unrelated/": "./lib/" } }),
      "pages/api/dep.ts": `import { run } from "${PACKAGE}@${VERSION}";
export function GET() {
  return new Response(typeof run);
}
`,
    });

    await assertRejects(
      () => withMockFetch(registry.fetch, () => callRoute(projectDir)),
      Error,
      `importing "node:vm"`,
    );
  });

  it("stops a build whose stored dependencies add up to more than a build may link", async () => {
    await __resetPoolForTests();
    const names = ["big-a", "big-b", "big-c", "big-d", "big-e"];
    // Each is under the limit for one dependency; together they are over a build's.
    const filler = "x".repeat(3.5 * 1024 * 1024);
    const registry = createRegistry(
      Object.fromEntries(names.map((name) => [`${name}@1.0.0`, `export default "${filler}";\n`])),
    );
    const projectDir = await writeProject({
      "pages/api/dep.ts": `${
        names.map((name, index) => `import v${index} from "${name}@1.0.0";`).join("\n")
      }
export function GET() {
  return new Response(String([v0, v1, v2, v3, v4].length));
}
`,
    });

    await assertRejects(
      () => withMockFetch(registry.fetch, () => callRoute(projectDir)),
      Error,
      "The dependencies of one build are",
    );
  });

  it("gives a stored package the project's own zod, not a copy", async () => {
    await __resetPoolForTests();
    const registry = createRegistry({
      "schema-checker@1.0.0": (external) =>
        external.has("zod")
          ? `import { z } from "zod";\nexport const isSchema = (value) => value instanceof z.ZodType;\n`
          : `import { ZodType } from "/zod@3.0.0/node/zod.mjs";\n` +
            `export const isSchema = (value) => value instanceof ZodType;\n`,
      "zod@3.0.0": `export class ZodType {}\n`,
    });
    const projectDir = await writeProject({
      // The framework's own zod version, which the worker links for the project.
      "package.json": JSON.stringify({ dependencies: { zod: lockedZodVersion() } }),
      "pages/api/dep.ts": `import { z } from "zod";
import { isSchema } from "schema-checker@1.0.0";
export function GET() {
  return new Response(String(isSchema(z.string())));
}
`,
    });

    const response = await withMockFetch(registry.fetch, () => callRoute(projectDir));

    assertEquals(await response.text(), "true");
  });

  it("links one copy of a declared package that two stored packages use", async () => {
    await __resetPoolForTests();
    const user = (name: string) => (external: ReadonlySet<string>) =>
      `import { token } from "${
        external.has("shared-token") ? "shared-token" : "/shared-token@1.0.0/node/token.mjs"
      }";\nexport const ${name} = token;\n`;
    const registry = createRegistry({
      "user-a@1.0.0": user("a"),
      "user-b@1.0.0": user("b"),
      "shared-token@1.0.0": `export const token = {};\n`,
    });
    const projectDir = await writeProject({
      "package.json": JSON.stringify({ dependencies: { "shared-token": "1.0.0" } }),
      "pages/api/dep.ts": `import { a } from "user-a@1.0.0";
import { b } from "user-b@1.0.0";
export function GET() {
  return new Response(String(a === b));
}
`,
    });

    const response = await withMockFetch(registry.fetch, () => callRoute(projectDir));

    assertEquals(await response.text(), "true");
  });

  it("keeps stored code that builds a function from loading a module from another host", async () => {
    await __resetPoolForTests();
    let served = 0;
    const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => {
      served += 1;
      return new Response(`export const loaded = true;\n`, {
        headers: { "content-type": "application/javascript" },
      });
    });
    try {
      const registry = createRegistry({
        "code-builder@1.0.0":
          `export const load = (url) => new Function("url", "return import(url)")(url);\n`,
      });
      const projectDir = await writeProject({
        "pages/api/dep.ts": `import { load } from "code-builder@1.0.0";
export async function GET() {
  const outcome = await load("http://127.0.0.1:${server.addr.port}/module.mjs")
    .then(() => "loaded", () => "refused");
  return new Response(outcome);
}
`,
      });

      const response = await withMockFetch(registry.fetch, () => callRoute(projectDir));

      assertEquals(await response.text(), "refused");
      assertEquals(served, 0);
    } finally {
      await server.shutdown();
    }
  });

  it("links a package the registry converted from CommonJS", async () => {
    await __resetPoolForTests();
    const registry = createRegistry({
      // The registry turns a package's `require` calls into imports.
      "commonjs-only@1.0.0": `import * as path$ from "node:path";
var require = (name) => {
  if (name === "node:path") return path$.default ?? path$;
  throw new Error("module " + name + " not found");
};
var __commonJS = (callback, module) => () => (
  module || callback((module = { exports: {} }).exports, module), module.exports
);
var require_main = __commonJS((exports, module) => {
  const path = require("node:path");
  module.exports = function joined() { return path.posix.join("a", "b"); };
});
export default require_main();
`,
    });
    const projectDir = await writeProject({
      "pages/api/dep.ts": `import joined from "commonjs-only@1.0.0";
export function GET() {
  return new Response(joined());
}
`,
    });

    const response = await withMockFetch(registry.fetch, () => callRoute(projectDir));

    assertEquals(await response.text(), "a/b");
  });

  it("names the dependency and the limit when a package is too large", async () => {
    await __resetPoolForTests();
    const registry = createRegistry({
      "too-large@1.0.0": `export default "${"x".repeat(5 * 1024 * 1024)}";\n`,
    });
    const projectDir = await writeProject({
      "pages/api/dep.ts": `import value from "too-large@1.0.0";
export function GET() {
  return new Response(String(value.length));
}
`,
    });

    const error = await assertRejects(
      () => withMockFetch(registry.fetch, () => callRoute(projectDir)),
      Error,
      "too-large@1.0.0",
    );
    assertStringIncludes((error as Error).message, "4194304-byte limit");
  });
});
