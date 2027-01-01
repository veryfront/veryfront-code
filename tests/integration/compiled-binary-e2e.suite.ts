/**
 * Compiled Binary E2E Tests - Kitchen Sink
 *
 * Tests the compiled binary distribution to ensure:
 * - Framework module resolution (/_vf_modules/_veryfront/) works
 * - Cache isolation between environments
 * - No dual React instance errors
 * - SSR rendering with framework components
 * - Layout and app provider wrapping
 * - Page context sharing across components
 *
 * The tests are defined here and registered by the shard files
 * (compiled-binary-e2e.shard-N.test.ts), which the e2e:binary suite runs in
 * parallel. This module is not a `*.test.ts` file, so directory runs do not
 * register its tests a second time.
 *
 * Run:
 *   deno task test:e2e:binary        # Uses cached binary if exists
 *   deno task test:e2e:binary:fresh  # Always recompiles binary
 *
 * Environment variables:
 *   VERYFRONT_BINARY=/path/to/bin    # Use specific binary path
 *   VERYFRONT_BINARY_FRESH=1         # Force recompilation
 */
import "../_helpers/contract-init.ts";

import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { afterAll, beforeAll, describe, it as registerTest } from "#veryfront/testing/bdd.ts";
import { join } from "#veryfront/compat/path/index.ts";
import { load as loadEnv } from "#veryfront/platform/compat/std/dotenv.ts";
import { PROVIDER_ENV_KEYS } from "../../scripts/test/suites.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { TEMPLATES } from "../../cli/commands/init/catalog.ts";
import {
  assertCounterHydration,
  assertHtmlDoesNotInclude,
  assertNoBrowserHydrationErrors,
  assertNoServerLogErrors,
  BINARY_PATH,
  cleanupBinaryTestCache,
  COMPILED_BINARY_E2E_OPTIONS,
  createTestProject,
  ensureBinaryCompiled,
  fetchOkHtml,
  getDirectiveSources,
  shardCompiledBinaryE2ETests,
  stripReactSSRMarkers,
  withBrowserPageAgainstServer,
  withServer,
} from "./compiled-binary-e2e.test-helpers.ts";

// Load .env file for test configuration (VERYFRONT_BINARY_FRESH, etc.)
try {
  await loadEnv({ export: true, allowEmptyValues: true, examplePath: null });
} catch {
  // .env file doesn't exist - that's fine
}
for (const key of PROVIDER_ENV_KEYS) Deno.env.delete(key);

// Each compiled-binary-e2e.shard-N.test.ts registers its share of these tests.
// Imported without a selected shard, this module registers all of them.
const it = shardCompiledBinaryE2ETests(registerTest);

// Proxy startup requires an explicit API origin. Requests in these tests are
// rejected by the proxy guard before this deterministic loopback URL is used.
const UNREACHABLE_LOCAL_PROXY_API_BASE_URL = "http://127.0.0.1:1";

const BROWSER_ESM_CSP = {
  "default-src": ["'self'"],
  "script-src": ["'self'", "'nonce-{NONCE}'", "https://esm.sh"],
  "style-src": ["'self'", "'unsafe-inline'"],
  "style-src-elem": ["'self'", "'unsafe-inline'"],
  "style-src-attr": ["'unsafe-inline'"],
  "img-src": ["'self'", "data:"],
  "font-src": ["'self'", "data:"],
  "connect-src": ["'self'"],
  "media-src": ["'self'", "blob:"],
  "worker-src": ["'self'", "blob:"],
  "object-src": ["'none'"],
  "frame-src": ["'self'"],
  "frame-ancestors": ["'none'"],
  "base-uri": ["'self'"],
  "form-action": ["'self'"],
} as const;

function assertInlineScriptHasNonce(html: string, marker: string, message: string): void {
  const markerIndex = html.indexOf(marker);
  assert(markerIndex >= 0, `${message}: marker was not rendered`);
  const openingTagStart = html.lastIndexOf("<script", markerIndex);
  const openingTagEnd = html.indexOf(">", openingTagStart);
  assert(openingTagStart >= 0 && openingTagEnd > openingTagStart, `${message}: tag is malformed`);
  assertStringIncludes(
    html.slice(openingTagStart, openingTagEnd + 1),
    'nonce="',
    `${message}: response nonce is missing`,
  );
}

async function configureBrowserEsmProject(
  projectDir: string,
  additionalConfig: Record<string, unknown> = {},
): Promise<void> {
  // Match the pinned modules served by the browser's offline React transport.
  const packagePath = join(projectDir, "package.json");
  const pkg = JSON.parse(await Deno.readTextFile(packagePath));
  pkg.dependencies = {
    ...pkg.dependencies,
    react: REACT_DEFAULT_VERSION,
    "react-dom": REACT_DEFAULT_VERSION,
  };
  await Deno.writeTextFile(packagePath, JSON.stringify(pkg, null, 2));
  await Deno.writeTextFile(
    join(projectDir, "veryfront.config.ts"),
    `export default ${
      JSON.stringify(
        {
          fs: { type: "local" },
          ...additionalConfig,
          security: { csp: BROWSER_ESM_CSP },
        },
        null,
        2,
      )
    };`,
  );
}

describe("Compiled Binary E2E", COMPILED_BINARY_E2E_OPTIONS, () => {
  beforeAll(async () => {
    await ensureBinaryCompiled();
  });

  afterAll(cleanupBinaryTestCache);

  it("emits only JSON events when compiled build initialization runs", async () => {
    const projectDir = await makeTempDir({ prefix: "compiled-build-json-" });
    try {
      await Deno.mkdir(join(projectDir, "app"));
      await Deno.writeTextFile(join(projectDir, "veryfront.config.mjs"), "export default {};");
      for (const flags of [["--json"], ["-j"], ["--json", "--verbose"], ["-j", "--verbose"]]) {
        for (const valid of [true, false]) {
          await Deno.writeTextFile(
            join(projectDir, "app/page.mdx"),
            valid ? "# JSON build fixture\n" : "# Broken\n\n<Foo\n",
          );
          const result = await new Deno.Command(BINARY_PATH, {
            args: ["build", "--preset", "embedded", ...flags],
            cwd: projectDir,
            env: { LOG_LEVEL: "INFO", LOG_FORMAT: "text", VERYFRONT_NO_UPDATE_CHECK: "1" },
            stdin: "null",
            stdout: "piped",
            stderr: "piped",
            signal: AbortSignal.timeout(120_000),
          }).output();
          assertEquals(result.code, valid ? 0 : 1, new TextDecoder().decode(result.stderr));
          const events = new TextDecoder().decode(result.stdout).trim().split("\n").map((line) =>
            JSON.parse(line)
          );
          const results = events.filter((event) => event.type === "result");
          assertEquals(results.length, 1);
          assertEquals(results[0].success, valid);
        }
      }
    } finally {
      await Deno.remove(projectDir, { recursive: true });
    }
  });

  it("should render Head and UI nonce consumers through compiled framework sources", async () => {
    const projectDir = await createTestProject(
      "head-test",
      `
import { Head } from "veryfront/head";
import { ColorModeScript } from "veryfront/ui";

export default function Home() {
  return (
    <>
      <Head>
        <title>Head Component Test</title>
        <script id="head-nonce-probe">{"globalThis.__vfHeadNonceProbe=true"}</script>
      </Head>
      <ColorModeScript storageKey="vf-binary-color-mode" />
      <div id="content">Head import works</div>
    </>
  );
}
`,
    );

    await withServer(projectDir, async (server) => {
      const html = await fetchOkHtml(server);

      assertHtmlDoesNotInclude(
        html,
        ["esm.sh/_vf_modules", "Module not found"],
        "Should not have module errors",
      );
      assertStringIncludes(html, "Head import works", "Should render content");
      assertInlineScriptHasNonce(
        html,
        'id="head-nonce-probe"',
        "Managed Head inline script",
      );
      assertInlineScriptHasNonce(
        html,
        'localStorage.getItem("vf-binary-color-mode")',
        "ColorModeScript",
      );

      const errorLogs = server.logs.filter((l) =>
        l.includes("esm.sh/_vf_modules") || l.includes("dual React") ||
        l.includes("Invalid hook call")
      );
      assertEquals(errorLogs.length, 0, `Should have no critical errors: ${errorLogs.join("\n")}`);
    });
  });

  it("should render page with veryfront/router import correctly", async () => {
    const projectDir = await createTestProject(
      "router-test",
      `
import { useRouter } from "veryfront/router";

export default function Home() {
  const router = useRouter();
  return <div id="content">Router pathname: {router.pathname}</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const html = await fetchOkHtml(server);

      assertHtmlDoesNotInclude(html, ["Module not found"], "Should resolve router import");
      assertStringIncludes(html, "Router pathname:");
    });
  });

  it("should render page with veryfront/fonts import correctly", async () => {
    const projectDir = await createTestProject(
      "fonts-test",
      `
import { GoogleFonts } from "veryfront/fonts";

export default function Home() {
  return (
    <>
      <GoogleFonts
        fonts={[
          { name: "Inter", weights: [400, 700], variable: "--font-inter" },
        ]}
      />
      <div id="content">Fonts import works</div>
    </>
  );
}
`,
    );

    await withServer(projectDir, async (server) => {
      const html = await fetchOkHtml(server);
      assertStringIncludes(html, "Fonts import works", "Should render page content");
      assertStringIncludes(html, "fonts.googleapis.com", "Should render Google Fonts link");
      assertStringIncludes(html, "--font-inter", "Should render generated CSS variables");

      const frameworkErrors = server.logs.filter((l) =>
        l.includes("Component has missing dependencies") ||
        l.includes("../components/Head.tsx") ||
        l.includes("Missing dependencies detected") ||
        l.includes("Render failed")
      );
      assertEquals(
        frameworkErrors.length,
        0,
        `Should have no framework dependency errors: ${frameworkErrors.join("\n")}`,
      );
    });
  });

  it("should handle multiple framework imports without React errors", async () => {
    const projectDir = await createTestProject(
      "multi-test",
      `
import { Head } from "veryfront/head";
import { useRouter } from "veryfront/router";

export default function Home() {
  const router = useRouter();
  return (
    <>
      <Head><title>Multi Import</title></Head>
      <div id="content">
        <h1>Multi Import Test</h1>
        <p>Current path: {router.pathname}</p>
      </div>
    </>
  );
}
`,
    );

    await withServer(projectDir, async (server) => {
      const html = await fetchOkHtml(server);
      assert(!html.includes("esm.sh/_vf_modules"));
      assert(!html.includes("Invalid hook call"), "Should not have React hooks error");
      assertStringIncludes(html, "Multi Import Test");

      const hookErrors = server.logs.filter((l) =>
        l.includes("Invalid hook call") || l.includes("more than one copy of React")
      );
      assertEquals(hookErrors.length, 0, "Should have no hook errors");
    });
  });

  it("should work with useState in client components", async () => {
    const projectDir = await createTestProject(
      "hooks-test",
      `
"use client";
import { useState } from "react";
import { Head } from "veryfront/head";

export default function Counter() {
  const [count] = useState(0);
  return (
    <>
      <Head><title>Counter</title></Head>
      <div id="content">Count: {count}</div>
    </>
  );
}
`,
    );

    await withServer(projectDir, async (server) => {
      const html = await fetchOkHtml(server);
      assert(!html.includes("Invalid hook call"), "Should not have hooks error");
      assert(!html.includes("more than one copy of React"), "Should not have dual React error");
    });
  });

  it("should not have cache path errors indicating cross-environment issues", async () => {
    const projectDir = await createTestProject(
      "cache-test",
      `
import { Head } from "veryfront/head";

export default function Home() {
  return (
    <>
      <Head><title>Cache Test</title></Head>
      <div id="content">Cache isolation works</div>
    </>
  );
}
`,
    );

    await withServer(projectDir, async (server) => {
      await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await fetchOkHtml(server);
      assertStringIncludes(html, "Cache isolation works");

      const cacheErrors = server.logs.filter((l) =>
        l.includes("file://") && l.includes("not found")
      );
      assertEquals(
        cacheErrors.length,
        0,
        `Should have no cache path errors: ${cacheErrors.join("\n")}`,
      );
    });
  });

  it("should render pages with _layout.tsx wrapping content", async () => {
    const projectDir = await createTestProject(
      "layout-test",
      `
export default function Home() {
  return <div id="page-content">Home Page Content</div>;
}
`,
      {
        "pages/layout.tsx": `
import { Head } from "veryfront/head";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Head><title>Layout Test</title></Head>
      <div id="layout-wrapper">
        <header id="layout-header">Site Header</header>
        <main>{children}</main>
        <footer id="layout-footer">Site Footer</footer>
      </div>
    </>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const html = await fetchOkHtml(server);

      assertStringIncludes(html, "Site Header", "Should render layout header");
      assertStringIncludes(html, "Home Page Content", "Should render page content");
      assertStringIncludes(html, "Site Footer", "Should render layout footer");
      assertStringIncludes(html, "layout-wrapper", "Should have layout wrapper");
    });
  });

  it("should render pages with app.tsx provider wrapping entire app", async () => {
    const projectDir = await createTestProject(
      "app-provider-test",
      `
export default function Home() {
  return <div id="page-content">Home page rendered</div>;
}
`,
      {
        "components/app.tsx": `
export default function App({ children }: { children: React.ReactNode }) {
  return (
    <div id="app-wrapper" data-testid="app-provider">
      <header id="app-header">App Header</header>
      {children}
    </div>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const html = await fetchOkHtml(server);

      assertStringIncludes(html, "app-wrapper", "Should have app wrapper from provider");
      assertStringIncludes(html, "App Header", "Should render app header");
      assertStringIncludes(html, "Home page rendered", "Should render page content");
    });
  });

  it("should render nested layouts correctly", async () => {
    const projectDir = await createTestProject(
      "nested-layout-test",
      `
export default function DashboardHome() {
  return <div id="dashboard-content">Dashboard Home</div>;
}
`,
      {
        "pages/layout.tsx": `
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <div id="root-layout">
      <nav id="root-nav">Root Nav</nav>
      {children}
    </div>
  );
}
`,
        "pages/dashboard/layout.tsx": `
export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <div id="dashboard-layout">
      <aside id="dashboard-sidebar">Dashboard Sidebar</aside>
      <div id="dashboard-main">{children}</div>
    </div>
  );
}
`,
        "pages/dashboard/index.tsx": `
export default function DashboardIndex() {
  return <div id="dashboard-index">Dashboard Index Page</div>;
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/dashboard`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "root-layout", "Should have root layout");
      assertStringIncludes(html, "Root Nav", "Should render root nav");
      assertStringIncludes(html, "dashboard-layout", "Should have dashboard layout");
      assertStringIncludes(html, "Dashboard Sidebar", "Should render dashboard sidebar");
      assertStringIncludes(html, "Dashboard Index Page", "Should render dashboard content");
    });
  });

  it("should work with app.tsx and layout.tsx together", async () => {
    const projectDir = await createTestProject(
      "app-layout-combo-test",
      `
export default function Home() {
  return <div id="page-content">Home Page Content</div>;
}
`,
      {
        "components/app.tsx": `
export default function App({ children }: { children: React.ReactNode }) {
  return (
    <div id="app-root">
      <div id="app-banner">App Banner</div>
      {children}
    </div>
  );
}
`,
        "pages/layout.tsx": `
import { Head } from "veryfront/head";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Head><title>App + Layout Test</title></Head>
      <div id="layout-container">
        <header id="layout-header">Layout Header</header>
        {children}
      </div>
    </>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "app-root", "Should have app wrapper");
      assertStringIncludes(html, "App Banner", "Should render app banner");
      assertStringIncludes(html, "layout-container", "Should have layout container");
      assertStringIncludes(html, "Layout Header", "Should render layout header");
      assertStringIncludes(html, "Home Page Content", "Should render page content");

      const reactErrors = server.logs.filter((l) =>
        l.includes("Invalid hook call") || l.includes("more than one copy of React")
      );
      assertEquals(reactErrors.length, 0, "Should have no React errors");
    });
  });

  it("should share page context between layout and page via usePageContext", async () => {
    const projectDir = await createTestProject(
      "page-context-test",
      `
import { usePageContext } from "veryfront/context";

export const frontmatter = {
  title: "My Page Title",
  customMeta: "custom-value-123",
};

export default function Home() {
  const ctx = usePageContext();
  return (
    <div id="page-content">
      <h1>Page title from context: {ctx?.frontmatter?.title || "none"}</h1>
      <p>Custom meta: {ctx?.frontmatter?.customMeta || "none"}</p>
    </div>
  );
}
`,
      {
        "pages/layout.tsx": `
import { Head } from "veryfront/head";
import { usePageContext } from "veryfront/context";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const ctx = usePageContext();
  const title = ctx?.frontmatter?.title || "Default Title";
  return (
    <>
      <Head><title>{title}</title></Head>
      <div id="layout-wrapper">
        <header id="layout-header">Layout title: {title}</header>
        <main>{children}</main>
      </div>
    </>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "layout-wrapper", "Should have layout wrapper");
      assertStringIncludes(html, "page-content", "Should have page content");

      const errors = server.logs.filter((l) =>
        l.includes("Invalid hook call") || l.includes("Module not found")
      );
      assertEquals(errors.length, 0, `Should have no errors: ${errors.join("\n")}`);
    });
  });

  it("should expose params and query through usePageContext in the compiled runtime", async () => {
    const projectDir = await createTestProject(
      "page-context-request-values-test",
      `
export default function Home() {
  return <div>Unused home page</div>;
}
`,
      {
        "pages/blog/[slug].tsx": `
import { usePageContext } from "veryfront/context";

export default function BlogPost() {
  const ctx = usePageContext();
  return (
    <div id="page-context">
      Page params: {ctx?.params?.slug || "none"} | Page query: {ctx?.query?.tab || "none"}
    </div>
  );
}
`,
        "pages/layout.tsx": `
import { usePageContext } from "veryfront/context";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const ctx = usePageContext();
  return (
    <div id="layout-wrapper">
      <header id="layout-context">
        Layout params: {ctx?.params?.slug || "none"} | Layout query: {ctx?.query?.lang || "none"}
      </header>
      <main>{children}</main>
    </div>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/blog/hello?tab=files&lang=en`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "layout-wrapper", "Should render layout wrapper");
      const normalizedHtml = stripReactSSRMarkers(html);
      assertStringIncludes(normalizedHtml, "Layout params: hello | Layout query: en");
      assertStringIncludes(normalizedHtml, "Page params: hello | Page query: files");

      const errors = server.logs.filter((l) =>
        l.includes("Invalid hook call") || l.includes("Module not found")
      );
      assertEquals(errors.length, 0, `Should have no errors: ${errors.join("\n")}`);
    });
  });

  it("should expose getServerData props to a layout via usePageContext().data at SSR", async () => {
    const projectDir = await createTestProject(
      "page-context-server-data-test",
      `
import type { DataContext } from "veryfront";

export async function getServerData(_ctx: DataContext) {
  return { props: { greeting: "hello-from-server-data" } };
}

export default function Home() {
  return <div id="page-content">page</div>;
}
`,
      {
        "pages/layout.tsx": `
import { usePageContext } from "veryfront/context";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // The layout was never passed the page's server data as a prop; it reads it
  // from the page context. This must work during the server render.
  const ctx = usePageContext();
  const greeting = (ctx?.data?.greeting as string) || "MISSING";
  return (
    <div id="layout-wrapper">
      <header id="layout-data">Layout data: {greeting}</header>
      <main>{children}</main>
    </div>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(
        response.status,
        200,
        `Should return 200\n${server.logs.join("").slice(-16000)}`,
      );
      const normalizedHtml = stripReactSSRMarkers(html);
      // The layout rendered the page's getServerData value at SSR — proving
      // server data reaches a layout via usePageContext().data without drilling.
      assertStringIncludes(normalizedHtml, "Layout data: hello-from-server-data");

      const errors = server.logs.filter((l) =>
        l.includes("Invalid hook call") || l.includes("Module not found")
      );
      assertEquals(errors.length, 0, `Should have no errors: ${errors.join("\n")}`);
    });
  });

  it("should handle API routes returning JSON", async () => {
    const projectDir = await createTestProject(
      "api-json-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/api/hello.ts": `
export function GET() {
  return Response.json({ message: "Hello from API", timestamp: Date.now() });
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/hello`);
      const body = await response.text();

      assertEquals(
        response.status,
        200,
        `Should return 200\nResponse body: ${body}\n${server.logs.join("").slice(-16000)}`,
      );
      assertEquals(
        response.headers.get("content-type")?.includes("application/json"),
        true,
        "Should be JSON",
      );
      const json = JSON.parse(body);
      assertEquals(json.message, "Hello from API", "Should return correct message");
      assert(json.timestamp > 0, "Should have timestamp");
    });
  });

  it("should expose root package exports to compiled-binary API routes", async () => {
    const projectDir = await createTestProject(
      "api-root-exports-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/api/validated.ts": `
import { createValidatedHandler } from "veryfront";

export function GET() {
  return Response.json({ exportType: typeof createValidatedHandler });
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/validated`);
      const body = await response.text();

      assertEquals(
        response.status,
        200,
        `Should return 200\nResponse body: ${body}\n${server.logs.join("").slice(-16000)}`,
      );
      assertEquals(JSON.parse(body), { exportType: "function" });
    });
  });

  it("should load CommonJS dependencies in compiled-binary API routes (#5471)", async () => {
    // A pg-shaped CommonJS package: a lazily required nested dependency, a
    // Node built-in, a default export that is an instance, and a subpath.
    const projectDir = await createTestProject(
      "api-cjs-deps-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "node_modules/cjs-db/package.json": JSON.stringify({ name: "cjs-db", main: "./lib" }),
        "node_modules/cjs-db/lib/index.js": `
const EventEmitter = require("events").EventEmitter;
class Pool extends EventEmitter {}
function Db() { this.Pool = Pool; }
Object.defineProperty(Db.prototype, "native", {
  get() { return require("cjs-db-types").name; },
});
module.exports = new Db();
module.exports.defaults = { port: 5432 };
`,
        "node_modules/cjs-db/lib/extra.js": `module.exports = { name: "extra" };`,
        "node_modules/cjs-db/node_modules/cjs-db-types/package.json": JSON.stringify({
          name: "cjs-db-types",
        }),
        "node_modules/cjs-db/node_modules/cjs-db-types/index.js":
          `exports.name = "types:" + typeof module.parent;`,
        "pages/api/db.ts": `
import db, { defaults } from "cjs-db";
import * as namespace from "cjs-db";
import extra from "cjs-db/lib/extra.js";

export async function GET() {
  const dynamic = await import("cjs-db");
  return Response.json({
    pool: typeof db.Pool,
    emitter: typeof new db.Pool().on,
    native: db.native,
    port: defaults.port,
    namespace: typeof namespace.default.Pool,
    extra: extra.name,
    dynamic: typeof dynamic.default.Pool,
  });
}
`,
      },
    );
    const packageJsonPath = join(projectDir, "package.json");
    const packageJson = JSON.parse(await Deno.readTextFile(packageJsonPath));
    packageJson.dependencies["cjs-db"] = "1.0.0";
    await Deno.writeTextFile(packageJsonPath, JSON.stringify(packageJson, null, 2));

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/db`);
      const body = await response.text();

      assertEquals(
        response.status,
        200,
        `Should return 200\nResponse body: ${body}\n${server.logs.join("").slice(-16000)}`,
      );
      assertEquals(JSON.parse(body), {
        pool: "function",
        emitter: "function",
        native: "types:object",
        port: 5432,
        namespace: "function",
        extra: "extra",
        dynamic: "function",
      });
    });
  });

  // The route reports which realm ran it. A project worker may read only the
  // project and the framework source, so statting "/" throws there; the host
  // realm of a compiled binary can read it.
  const REALM_PROBE_ROUTE = `
export function GET() {
  let realm = "host";
  if (typeof Deno === "undefined") {
    realm = "worker";
  } else {
    try {
      Deno.statSync("/");
    } catch {
      realm = "worker";
    }
  }
  return Response.json({ message: "Hello from API", realm });
}
`;

  async function assertApiRouteRealm(
    name: string,
    env: Record<string, string>,
    expectedRealm: "host" | "worker",
  ): Promise<void> {
    const projectDir = await createTestProject(
      name,
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      { "pages/api/hello.ts": REALM_PROBE_ROUTE },
    );

    await withServer(
      projectDir,
      async (server) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/api/hello`);
        const body = await response.text();

        assertEquals(
          response.status,
          200,
          `Should serve the API route\nResponse body: ${body}\n${
            server.logs.join("").slice(-16000)
          }`,
        );
        assertEquals(
          JSON.parse(body),
          { message: "Hello from API", realm: expectedRealm },
          `API route ran in the wrong realm\n${server.logs.join("").slice(-16000)}`,
        );
      },
      "production",
      env,
    );
  }

  it("runs API routes in the host realm when API isolation is not requested", async () => {
    // Control: proves the realm probe tells the host realm from a worker.
    await assertApiRouteRealm(
      "isolation-off-realm-test",
      { VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1" },
      "host",
    );
  });

  it("serves an isolated API route end to end from a project worker", async () => {
    await assertApiRouteRealm(
      "isolation-served-test",
      { WORKER_ISOLATION_ENABLED: "1", WORKER_ISOLATION_API: "1" },
      "worker",
    );
  });

  it("keeps API routes in the project worker despite a broad host execution grant", async () => {
    // The broad grant must never pull an isolated API route into the host realm.
    await assertApiRouteRealm(
      "isolation-grant-test",
      {
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_API: "1",
        VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1",
      },
      "worker",
    );
  });

  // The route reports the process that ran it. A project worker shares the
  // server's process; a project runner is a process of its own. The framework
  // import proves the runner resolves what the route was built against.
  const PROCESS_PROBE_ROUTE = `
import { createValidatedHandler } from "veryfront";

export function GET() {
  return Response.json({ pid: Deno.pid, exportType: typeof createValidatedHandler });
}
`;

  async function fetchApiRouteProcess(
    name: string,
    env: Record<string, string>,
  ): Promise<{ routePid: unknown; serverPid: number; exportType: unknown }> {
    const projectDir = await createTestProject(
      name,
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      { "pages/api/process.ts": PROCESS_PROBE_ROUTE },
    );
    let result: { routePid: unknown; serverPid: number; exportType: unknown } | undefined;

    await withServer(
      projectDir,
      async (server) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/api/process`);
        const body = await response.text();

        assertEquals(
          response.status,
          200,
          `Should serve the API route\nResponse body: ${body}\n${
            server.logs.join("").slice(-16000)
          }`,
        );
        const json = JSON.parse(body) as { pid: unknown; exportType: unknown };
        result = { routePid: json.pid, serverPid: server.process.pid, exportType: json.exportType };
      },
      "production",
      { WORKER_ISOLATION_ENABLED: "1", WORKER_ISOLATION_API: "1", ...env },
    );

    assert(result, "The server did not answer");
    return result;
  }

  it("runs an isolated API route in the server's process by default", async () => {
    // Control: proves the process probe tells a worker from a runner process.
    const { routePid, serverPid, exportType } = await fetchApiRouteProcess(
      "isolation-worker-process-test",
      {},
    );

    assertEquals(routePid, serverPid);
    assertEquals(exportType, "function");
  });

  it("runs an isolated API route in a compiled runner process of its own", async () => {
    const { routePid, serverPid, exportType } = await fetchApiRouteProcess(
      "isolation-runner-process-test",
      { WORKER_ISOLATION_PROCESS: "1" },
    );

    assert(Number.isInteger(routePid), `Route did not report a pid: ${routePid}`);
    assert(routePid !== serverPid, "The route ran in the server's process");
    assertEquals(exportType, "function");
  });

  it("sends a runner process's outbound calls through the host's socket files", async () => {
    const target = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      () => new Response("egress target"),
    );
    const projectDir = await createTestProject(
      "isolation-runner-egress-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/api/egress.ts": `
async function attempt(run: () => Promise<string>): Promise<string> {
  try {
    return await run();
  } catch (error) {
    return (error as Error).message;
  }
}

export async function GET(request: Request) {
  const target = new URL(new URL(request.url).searchParams.get("target") ?? "");
  const port = Number(target.port);
  return Response.json({
    fetched: await attempt(async () => await (await fetch(target)).text()),
    raw: await attempt(async () => {
      (await Deno.connect({ hostname: target.hostname, port })).close();
      return "connected";
    }),
    tls: await attempt(async () => {
      (await Deno.connectTls({ hostname: target.hostname, port })).close();
      return "connected";
    }),
  });
}
`,
      },
    );

    try {
      await withServer(
        projectDir,
        async (server) => {
          const url = new URL(`http://127.0.0.1:${server.port}/api/egress`);
          url.searchParams.set("target", `http://127.0.0.1:${target.addr.port}/`);
          const response = await fetch(url);
          const body = await response.text();

          assertEquals(
            response.status,
            200,
            `Should serve the API route\nResponse body: ${body}\n${
              server.logs.join("").slice(-16000)
            }`,
          );
          // Only the socket-file proxy refuses raw TLS, so the third value
          // proves which transport the runner was given.
          assertEquals(JSON.parse(body), {
            fetched: "egress target",
            raw: "connected",
            tls:
              "Worker network egress blocked: raw TLS connections are unavailable in this runner",
          });
        },
        "production",
        {
          WORKER_ISOLATION_ENABLED: "1",
          WORKER_ISOLATION_API: "1",
          WORKER_ISOLATION_PROCESS: "1",
          // The target is on loopback, which the broker refuses by default.
          VERYFRONT_WORKER_ALLOW_INTERNAL_EGRESS: "1",
        },
      );
    } finally {
      await target.shutdown();
    }
  });

  it("refuses to generate code from a string while rendering a page", async () => {
    const projectDir = await createTestProject(
      "code-generation-test",
      `
function generate(): string {
  try {
    return String(new Function("return 1")());
  } catch (error) {
    return (error as Error).name;
  }
}

export default function Home() {
  return <div data-code-generation={generate()}>Home Page</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `${html}\n${server.logs.join("").slice(-16000)}`);
      assertStringIncludes(html, 'data-code-generation="EvalError"');
    }, "production");
  });

  // A project agent is registered in the host realm. A route that serves it
  // by id runs in the project worker, which hands the agent request back to
  // the host. The agent here streams a fixed reply, so no model is called.
  const STATIC_REPLY_AGENT = `
const encoder = new TextEncoder();
function event(payload) {
  return encoder.encode("data: " + JSON.stringify(payload) + "\\n\\n");
}
export default {
  id: "assistant",
  config: { id: "assistant", system: "Static test agent.", model: "anthropic/claude-sonnet-4-6" },
  generate() {
    throw new Error("not used");
  },
  stream() {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(event({ type: "message-start", messageId: "msg-1" }));
        controller.enqueue(event({ type: "text-start", id: "text-1" }));
        controller.enqueue(event({ type: "text-delta", id: "text-1", delta: "reply from the host agent" }));
        controller.enqueue(event({ type: "text-end", id: "text-1" }));
        controller.close();
      },
    });
    return Promise.resolve({
      toDataStreamResponse: () =>
        new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    });
  },
  respond() {
    return Promise.resolve(new Response("not used"));
  },
  getMemory() {
    throw new Error("not used");
  },
  getMemoryStats() {
    return Promise.resolve({ totalMessages: 0, estimatedTokens: 0, type: "conversation" });
  },
  clearMemory() {
    return Promise.resolve();
  },
};
`;

  it("serves a project agent by id from an isolated API route", async () => {
    const projectDir = await createTestProject(
      "isolation-agent-route-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "agents/assistant.ts": STATIC_REPLY_AGENT,
        "pages/api/agent.ts": `import { createAgUiHandler } from "veryfront/agent";
export const POST = createAgUiHandler("assistant");
`,
        "pages/api/missing-agent.ts": `import { createAgUiHandler } from "veryfront/agent";
export const POST = createAgUiHandler("missing-agent");
`,
      },
    );
    const agUiBody = JSON.stringify({
      threadId: "8c4f0b8e-2a63-4c55-9d43-0f5a4b8e7c11",
      messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "hello" }] }],
    });

    await withServer(
      projectDir,
      async (server) => {
        const post = (path: string) =>
          fetch(`http://127.0.0.1:${server.port}${path}`, {
            method: "POST",
            // A cookieless bearer caller is not a browser, so CSRF does not apply.
            headers: {
              authorization: "Bearer e2e-client",
              "content-type": "application/json",
            },
            body: agUiBody,
          });

        const response = await post("/api/agent");
        const body = await response.text();
        const logs = server.logs.join("").slice(-16000);
        assertEquals(response.status, 200, `Should serve the agent route\n${body}\n${logs}`);
        assertEquals(response.headers.get("content-type"), "text/event-stream");
        assert(
          body.includes("reply from the host agent"),
          `Should stream the agent reply\n${body}\n${logs}`,
        );

        const missing = await post("/api/missing-agent");
        assertEquals(missing.status, 404);
        assertEquals(await missing.json(), { error: "Agent not found" });
      },
      "production",
      {
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_API: "1",
        VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION: "1",
      },
    );
  });

  // Tenant isolation across projects served by one process. Each project's
  // page reports the realm its data function ran in, so a run also proves the
  // module never ran on the host.
  const ISOLATION_BUSY_MS = 2_500;

  function isolationProjectPage(
    name: string,
    busyData: boolean,
    busyRender: boolean,
    hostImportMarker: string,
  ): string {
    return `
function realm() {
  try {
    Deno.statSync("/");
    return "host";
  } catch {
    return "worker";
  }
}

// A project worker cannot write files: the marker appears only if the host
// realm ever imports this module.
try {
  Deno.writeTextFileSync(${JSON.stringify(hostImportMarker)}, "imported");
} catch {
  // project worker
}

export async function getServerData() {
  ${busyData ? `const end = Date.now() + ${ISOLATION_BUSY_MS}; while (Date.now() < end) {}` : ""}
  return { props: { realm: realm() } };
}

export default function Page({ realm: dataRealm }: { realm: string }) {
  ${busyRender ? `const end = Date.now() + ${ISOLATION_BUSY_MS}; while (Date.now() < end) {}` : ""}
  return <div id="out">${name} data realm: {dataRealm}, render realm: {realm()}</div>;
}
`;
  }

  function hostImportMarker(root: string, project: string): string {
    return join(root, `${project}.host-imported`);
  }

  async function exists(path: string): Promise<boolean> {
    try {
      await Deno.stat(path);
      return true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
  }

  /** Two projects under one served root, addressed by `<slug>.localhost`. */
  async function createTwoProjectRoot(busyRender: boolean): Promise<string> {
    const root = await Deno.makeTempDir({ prefix: "vf-e2e-two-projects-" });
    for (const [name, busy] of [["project-a", true], ["project-b", false]] as const) {
      const dir = join(root, "projects", name);
      await Deno.mkdir(join(dir, "pages"), { recursive: true });
      await Deno.writeTextFile(
        join(dir, "package.json"),
        JSON.stringify({
          name,
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        }),
      );
      await Deno.writeTextFile(
        join(dir, "veryfront.config.ts"),
        `export default { fs: { type: "local" } };`,
      );
      await Deno.writeTextFile(
        join(dir, "pages", "index.tsx"),
        isolationProjectPage(name, busy, busy && busyRender, hostImportMarker(root, name)),
      );
    }
    return root;
  }

  /**
   * GET a project path by Host header (fetch drops a Host override). A session
   * cookie keeps the render cache out of the measurement.
   */
  async function requestProjectPage(
    port: number,
    project: string,
    path = "/",
  ): Promise<{ status: number; body: string; ms: number; timing?: string }> {
    const start = performance.now();
    const conn = await Deno.connect({ hostname: "127.0.0.1", port });
    try {
      const request = `GET ${path} HTTP/1.1\r\nHost: ${project}.localhost:${port}\r\n` +
        "Cookie: session=isolation-e2e\r\nConnection: close\r\n\r\n";
      const payload = new TextEncoder().encode(request);
      for (let written = 0; written < payload.length;) {
        written += await conn.write(payload.subarray(written));
      }
      const chunks: Uint8Array[] = [];
      const buffer = new Uint8Array(65_536);
      while (true) {
        const read = await conn.read(buffer);
        if (read === null) break;
        chunks.push(buffer.slice(0, read));
      }
      const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const raw = new TextDecoder().decode(bytes);
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1] ?? 0);
      const separator = raw.indexOf("\r\n\r\n");
      return {
        status,
        body: separator === -1 ? "" : stripReactSSRMarkers(raw.slice(separator + 4)),
        ms: performance.now() - start,
        timing: /\r\nserver-timing: ([^\r]*)/i.exec(raw.slice(0, separator))?.[1],
      };
    } finally {
      try {
        conn.close();
      } catch {
        // already closed by the server
      }
    }
  }

  /**
   * Request project B repeatedly while project A's request is busy and return
   * A's response with B's latencies over that window. A host-only endpoint is
   * probed alongside: its latency is the host event-loop lag. Every probe
   * started inside the window counts, even one that finishes after it.
   *
   * `until` sets the window's end:
   * - `"a-data-spin"` stops well before A's data function stops spinning
   *   (300 ms to 2,000 ms of its 2,500 ms). With only data isolated, A's page
   *   then renders on the host by design, which is not what that test measures.
   * - `"a-response"` runs until A's response arrives, covering both of A's
   *   busy phases when its page also renders in its worker.
   *
   * `timeline` lists each probe as `<kind>@<start ms>+<duration ms>` with B's
   * Server-Timing phases, for a failure message.
   */
  async function measureWhileProjectABusy(
    port: number,
    until: "a-data-spin" | "a-response",
  ): Promise<{
    a: { status: number; body: string; ms: number };
    b: { status: number; body: string; ms: number };
    worstBMs: number;
    bMs: number[];
    hostLagMs: number[];
    timeline: string;
  }> {
    let aDone = false;
    const origin = performance.now();
    let aDoneAt = 0;
    const aRequest = requestProjectPage(port, "project-a").finally(() => {
      aDone = true;
      aDoneAt = performance.now() - origin;
    });
    const windowEnd = origin + ISOLATION_BUSY_MS - 500;
    const inWindow = () => until === "a-response" ? !aDone : performance.now() < windowEnd;
    const events: string[] = [];
    const note = (kind: string, start: number, ms: number, timing?: string) => {
      const phases = (timing ?? "").split(", ").filter((m) => !/dur=0\.\d\d$/.test(m));
      events.push(
        `${kind}@${Math.round(start - origin)}+${Math.round(ms)}` +
          (phases.length > 1 ? `[${phases.join(" ")}]` : ""),
      );
    };
    // Let project A's request reach its busy loop.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const hostLagMs: number[] = [];
    const probeHost = (async () => {
      while (inWindow()) {
        const start = performance.now();
        const response = await fetch(`http://127.0.0.1:${port}/healthz`);
        await response.body?.cancel();
        const ms = performance.now() - start;
        hostLagMs.push(ms);
        note("host", start, ms);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();
    const bMs: number[] = [];
    let b: Awaited<ReturnType<typeof requestProjectPage>>;
    do {
      const start = performance.now();
      b = await requestProjectPage(port, "project-b");
      bMs.push(b.ms);
      note("b", start, b.ms, b.timing);
    } while (inWindow());
    await probeHost;
    const a = await aRequest;
    const timeline = `A done @${Math.round(aDoneAt)}ms; ${events.join(" ")}`;
    return { a, b, worstBMs: Math.max(...bMs), bMs, hostLagMs, timeline };
  }

  function median(values: number[]): number {
    const sorted = [...values].sort((x, y) => x - y);
    return sorted[Math.floor(sorted.length / 2)]!;
  }

  async function measureDataIsolation() {
    const root = await createTwoProjectRoot(false);
    await withServer(
      root,
      async (server) => {
        const logs = () => server.logs.join("").slice(-16000);
        // Build both projects once, so the measurement is request handling.
        for (const project of ["project-a", "project-b"]) {
          const warm = await requestProjectPage(server.port, project);
          assertEquals(warm.status, 200, `warm-up of ${project} failed\n${warm.body}\n${logs()}`);
        }

        const { a, b, worstBMs, timeline } = await measureWhileProjectABusy(
          server.port,
          "a-data-spin",
        );

        assertEquals(a.status, 200, `project A failed\n${a.body}\n${logs()}`);
        assertStringIncludes(a.body, "project-a data realm: worker,");
        assertEquals(b.status, 200, `project B failed\n${b.body}\n${logs()}`);
        assertStringIncludes(b.body, "project-b data realm: worker,");
        assert(a.ms >= ISOLATION_BUSY_MS, `project A did not spin (${Math.round(a.ms)}ms)`);
        console.log(
          `[isolation-e2e] data: project A ${Math.round(a.ms)}ms, ` +
            `project B worst ${Math.round(worstBMs)}ms while A was busy`,
        );
        assert(
          worstBMs < 750,
          `project B took ${
            Math.round(worstBMs)
          }ms while project A's data function spun\ntimeline: ${timeline}\n${logs()}`,
        );
      },
      "production",
      {
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_DATA: "1",
        VERYFRONT_ENABLE_PERF_PROFILING: "1",
        VERYFRONT_ENABLE_SERVER_TIMING: "1",
      },
    );
  }

  async function measureRenderIsolation() {
    const root = await createTwoProjectRoot(true);
    await withServer(
      root,
      async (server) => {
        const logs = () => server.logs.join("").slice(-16000);
        // Build both projects once, so the measurement is request handling.
        // Project A's render spins on every request, warm-up included.
        for (const project of ["project-a", "project-b"]) {
          const warm = await requestProjectPage(server.port, project);
          assertEquals(warm.status, 200, `warm-up of ${project} failed\n${warm.body}\n${logs()}`);
        }

        const { a, b, bMs, hostLagMs, timeline } = await measureWhileProjectABusy(
          server.port,
          "a-response",
        );

        assertEquals(a.status, 200, `project A failed\n${a.body}\n${logs()}`);
        assertStringIncludes(a.body, "project-a data realm: worker, render realm: worker");
        assertEquals(b.status, 200, `project B failed\n${b.body}\n${logs()}`);
        assertStringIncludes(b.body, "project-b data realm: worker, render realm: worker");
        assert(
          a.ms >= ISOLATION_BUSY_MS,
          `project A's render did not spin (${Math.round(a.ms)}ms)`,
        );
        for (const project of ["project-a", "project-b"]) {
          assertEquals(
            await exists(hostImportMarker(root, project)),
            false,
            `${project}'s page module was imported in the host realm`,
          );
        }
        console.log(
          `[isolation-e2e] render: project A ${Math.round(a.ms)}ms; project B ` +
            `${bMs.length} requests p50 ${Math.round(median(bMs))}ms max ${
              Math.round(Math.max(...bMs))
            }ms; host probe p50 ${Math.round(median(hostLagMs))}ms max ${
              Math.round(Math.max(...hostLagMs))
            }ms while A was busy`,
        );
        assert(
          Math.max(...bMs) < 750,
          `project B took ${
            Math.round(Math.max(...bMs))
          }ms while project A's render spun\ntimeline: ${timeline}\n${logs()}`,
        );
        assert(
          Math.max(...hostLagMs) < 250,
          `host stalled ${
            Math.round(Math.max(...hostLagMs))
          }ms while project A's render spun\ntimeline: ${timeline}`,
        );
      },
      "production",
      {
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_DATA: "1",
        WORKER_ISOLATION_SSR: "1",
        VERYFRONT_ENABLE_PERF_PROFILING: "1",
        VERYFRONT_ENABLE_SERVER_TIMING: "1",
      },
    );
  }

  // Both probes spin a CPU during warm-up and measurement. Run them in sequence
  // so neither probe measures contention from the other on the four-vCPU runner.
  it.group(
    [
      "serves another project promptly while one project's page data spins in its worker",
      measureDataIsolation,
    ],
    ["renders each project's pages in its own worker under SSR isolation", measureRenderIsolation],
  );

  it("should drain an active SSE response before production serve exits on SIGTERM", async () => {
    const projectDir = await createTestProject(
      "sigterm-drain-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/api/events.ts": `
const encoder = new TextEncoder();

export function GET() {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("data: open\\n\\n"));
      setTimeout(() => {
        controller.enqueue(encoder.encode("data: complete\\n\\n"));
        controller.close();
      }, 1500);
    },
  }), {
    headers: { "content-type": "text/event-stream" },
  });
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/events`);
      assertEquals(
        response.status,
        200,
        `Should start the SSE response\n${server.logs.join("").slice(-16000)}`,
      );

      const reader = response.body?.getReader();
      assert(reader, "Should expose the SSE response body");
      const firstChunk = await reader.read();
      assertEquals(firstChunk.done, false, "Should keep the SSE response open");

      let processExited = false;
      const statusPromise = server.process.status.then((status) => {
        processExited = true;
        return status;
      });

      server.process.kill("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 250));
      assertEquals(
        processExited,
        false,
        `Production serve exited before the active SSE response drained:\n${server.logs.join("")}`,
      );

      while (!(await reader.read()).done) {
        // Consume the body so request tracking can observe stream completion.
      }

      const status = await Promise.race([
        statusPromise,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Production serve did not exit after SSE drain")),
            10_000,
          )
        ),
      ]);
      assertEquals(status.success, true, "Production serve should exit successfully after drain");

      for (let attempt = 0; attempt < 100; attempt++) {
        if (server.logs.join("").includes("Graceful shutdown complete")) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const logs = server.logs.join("");
      const receivedSignalIndex = logs.indexOf(
        "Received SIGTERM, initiating graceful shutdown...",
      );
      const drainedIndex = logs.indexOf("All requests drained successfully");
      const shutdownCompleteIndex = logs.indexOf("Graceful shutdown complete");

      assert(receivedSignalIndex >= 0, `Should log SIGTERM handling:\n${logs}`);
      assert(drainedIndex > receivedSignalIndex, `Should drain after SIGTERM:\n${logs}`);
      assert(
        shutdownCompleteIndex > drainedIndex,
        `Should complete shutdown after the SSE response drains:\n${logs}`,
      );
    });
  });

  it("should handle nested API routes", async () => {
    const projectDir = await createTestProject(
      "api-nested-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/api/users/list.ts": `
export function GET() {
  return Response.json({ users: ["alice", "bob"], count: 2 });
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/users/list`);
      assertEquals(
        response.status,
        200,
        `Should return 200\n${server.logs.join("").slice(-16000)}`,
      );

      const json = await response.json();
      assertEquals(json.count, 2, "Should return user count");
      assertEquals(json.users.length, 2, "Should return users array");
    });
  });

  it("should load a TypeScript middleware.ts in the compiled binary (issue #206)", async () => {
    const projectDir = await createTestProject(
      "ts-middleware",
      `export default function Home() { return <div id="content">home</div>; }`,
      {
        "middleware.ts": `
export default async function middleware(
  c: { req: Request },
  next: () => Promise<Response | undefined>,
): Promise<Response | undefined> {
  const response = await next();
  response?.headers.set("x-vf-middleware", new URL(c.req.url).pathname);
  return response;
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      await response.body?.cancel();
      // Before the fix, the compiled binary raw-import()s the .ts source and
      // every route 500s with "Unexpected token ':'". Transpiling the source
      // (shared with the virtual-FS loader) before import fixes it.
      assertEquals(
        response.status,
        200,
        `TS middleware.ts should not 500 the route in the compiled binary.\nLogs:\n${
          server.logs.join("\n").slice(-4000)
        }`,
      );
      assertEquals(
        response.headers.get("x-vf-middleware"),
        "/",
        "TS middleware should have run and stamped the response header",
      );
    });
  });

  it("should resolve a sibling import from a compiled-binary middleware.ts (issue #206)", async () => {
    const projectDir = await createTestProject(
      "ts-middleware-sibling",
      `export default function Home() { return <div id="content">home</div>; }`,
      {
        "mw-marker.mjs": `export const MARKER = "sibling-import-ok";`,
        "middleware.ts": `
import { MARKER } from "./mw-marker.mjs";
export default async function middleware(
  c: { req: Request },
  next: () => Promise<Response | undefined>,
): Promise<Response | undefined> {
  const response = await next();
  response?.headers.set("x-vf-sibling", MARKER);
  return response;
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      await response.body?.cancel();
      assertEquals(response.status, 200, "Route should load");
      // The transpiled middleware is written ADJACENT to the source so its
      // relative sibling imports resolve exactly as the original would; an
      // OS-temp write would break this specifier.
      assertEquals(
        response.headers.get("x-vf-sibling"),
        "sibling-import-ok",
        "Sibling import from the transpiled middleware should resolve",
      );
    });
  });

  it("should render MDX pages correctly", async () => {
    const projectDir = await createTestProject(
      "mdx-basic-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/blog/hello.mdx": `---
title: Hello World
author: Test Author
---

# Welcome to My Blog

This is a **markdown** page with _formatting_.

- Item 1
- Item 2
- Item 3
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/blog/hello`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "Welcome to My Blog", "Should render heading");
      assertStringIncludes(html, "<strong>markdown</strong>", "Should render bold");
      assertStringIncludes(html, "<em>formatting</em>", "Should render italic");
      assertStringIncludes(html, "Item 1", "Should render list items");
    });
  });

  it("should render MDX with React components", async () => {
    const projectDir = await createTestProject(
      "mdx-components-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/docs/guide.mdx": `
import { Head } from "veryfront/head";

<Head><title>MDX with Components</title></Head>

# Documentation Guide

<div className="custom-component" id="mdx-react-component">
  This is a React component inside MDX!
</div>

Regular markdown content follows.
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const html = await fetchOkHtml(server, "/docs/guide");

      assertStringIncludes(html, "Documentation Guide", "Should render heading");
      assertStringIncludes(html, "mdx-react-component", "Should render React component");
      assertStringIncludes(
        html,
        "This is a React component inside MDX",
        "Should render component content",
      );
    });
  });

  it("should handle dynamic [slug] routes", async () => {
    const projectDir = await createTestProject(
      "dynamic-slug-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/blog/[slug].tsx": `
export default function BlogPost({ params }: { params: { slug: string } }) {
  return (
    <div id="blog-post">
      <h1>Blog Post: {params?.slug || "unknown"}</h1>
      <p>Dynamic route works!</p>
    </div>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/blog/my-first-post`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "blog-post", "Should render blog post container");
      assertStringIncludes(html, "Dynamic route works", "Should render dynamic content");
    });
  });

  it("should handle dynamic routes at root level", async () => {
    const projectDir = await createTestProject(
      "dynamic-root-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/[page].tsx": `
export default function DynamicPage({ params }: { params: { page: string } }) {
  return (
    <div id="dynamic-root-page">
      <h1>Dynamic Root Page</h1>
      <p>This is a root-level dynamic route</p>
    </div>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/about-us`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "dynamic-root-page", "Should render dynamic page");
      assertStringIncludes(html, "Dynamic Root Page", "Should render heading");
    });
  });

  it("should handle catch-all [...slug] routes", async () => {
    const projectDir = await createTestProject(
      "catchall-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/docs/[...slug].tsx": `
export default function DocsPage({ params }: { params: { slug: string[] } }) {
  const slugPath = params?.slug?.join("/") || "root";
  return (
    <div id="docs-page">
      <h1>Documentation</h1>
      <p>Path: {slugPath}</p>
    </div>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/docs/getting-started/installation/linux`,
      );
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "docs-page", "Should render docs container");
      assertStringIncludes(html, "Documentation", "Should render heading");
    });
  });

  it("should return 404 for non-existent pages", async () => {
    const projectDir = await createTestProject(
      "404-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/this-page-does-not-exist`);
      assertEquals(response.status, 404, "Should return 404 for missing page");
    });
  });

  it("should return 404 with informative message", async () => {
    const projectDir = await createTestProject(
      "404-message-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/nonexistent-page`);
      const html = await response.text();

      assertEquals(response.status, 404, "Should return 404");
      assertStringIncludes(html, "Not Found", "Should show not found message");
    });
  });

  it("should handle error.tsx boundary for component errors", async () => {
    const projectDir = await createTestProject(
      "error-boundary-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/layout.tsx": `
export default function Layout({ children }: { children: React.ReactNode }) {
  return <div id="layout">{children}</div>;
}
`,
        "pages/error.tsx": `
"use client";
export default function ErrorPage({ error }: { error: Error }) {
  return (
    <div id="error-boundary">
      <h1>Something went wrong</h1>
      <p>An error occurred while rendering this page.</p>
    </div>
  );
}
`,
        "pages/broken.tsx": `
export default function BrokenPage() {
  throw new Error("Intentional error for testing");
  return <div>This should not render</div>;
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/broken`);
      assert(response.status === 200 || response.status === 500, "Should return 200 or 500");
    });
  });

  it("should handle inline styles and className in components", async () => {
    const projectDir = await createTestProject(
      "styles-test",
      `
export default function Home() {
  return (
    <div className="styled-container" style={{ backgroundColor: "blue", padding: "20px" }}>
      <h1 className="styled-heading" style={{ color: "white" }}>Styled Page</h1>
      <p>Page with inline styles works correctly</p>
    </div>
  );
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "styled-container", "Should have styled container class");
      assertStringIncludes(html, "Styled Page", "Should render page content");
      assertStringIncludes(html, "background-color", "Should have inline styles");
    });
  });

  it("should serve static files from public directory", async () => {
    const projectDir = await createTestProject(
      "static-files-test",
      `
export default function Home() {
  return (
    <div>
      <img src="/logo.svg" alt="Logo" />
      <p>Static files test</p>
    </div>
  );
}
`,
      {
        "public/logo.svg":
          `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="40" fill="blue"/></svg>`,
        "public/robots.txt": `User-agent: *\nAllow: /`,
      },
    );

    await withServer(projectDir, async (server) => {
      const svgResponse = await fetch(`http://127.0.0.1:${server.port}/logo.svg`);
      assertEquals(svgResponse.status, 200, "Should serve SVG file");
      const svgContent = await svgResponse.text();
      assertStringIncludes(svgContent, "<svg", "Should contain SVG content");

      const robotsResponse = await fetch(`http://127.0.0.1:${server.port}/robots.txt`);
      assertEquals(robotsResponse.status, 200, "Should serve robots.txt");
      const robotsContent = await robotsResponse.text();
      assertStringIncludes(robotsContent, "User-agent", "Should contain robots content");
    });
  });

  it("should work correctly in production mode", async () => {
    const projectDir = await createTestProject(
      "production-mode-test",
      `
import { Head } from "veryfront/head";

export default function Home() {
  return (
    <>
      <Head><title>Production Test</title></Head>
      <div id="production-content">
        <h1>Production Mode</h1>
        <p>Environment: {process.env.NODE_ENV}</p>
      </div>
    </>
  );
}
`,
    );

    await withServer(
      projectDir,
      async (server) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/`);
        const html = await response.text();

        assertEquals(response.status, 200, "Should return 200 in production mode");
        assertStringIncludes(html, "production-content", "Should render content");
        assertStringIncludes(html, "Production Mode", "Should render heading");

        const criticalErrors = server.logs.filter((l) =>
          l.includes("FATAL") || l.includes("Unhandled") || l.includes("esm.sh/_vf_modules")
        );
        assertEquals(
          criticalErrors.length,
          0,
          `Should have no critical errors: ${criticalErrors.join("\n")}`,
        );
      },
      "production",
    );
  });

  // Regression test: Ensure deno.json relative paths don't corrupt framework imports
  // Issue: deno.json with "veryfront/router": "./src/react/router/index.tsx" was
  // overwriting the correct default mapping, causing runtime errors.
  it("should resolve framework imports when project has deno.json with relative paths", async () => {
    const projectDir = await createTestProject(
      "deno-json-relative-test",
      `
import { useRouter } from "veryfront/router";
import { Head } from "veryfront/head";

export default function Home() {
  const router = useRouter();
  return (
    <>
      <Head><title>Deno.json Test</title></Head>
      <div id="content">
        <h1>Router works with deno.json</h1>
        <p>Pathname: {router.pathname}</p>
      </div>
    </>
  );
}
`,
      {
        // This deno.json has relative paths that should NOT corrupt framework imports
        "deno.json": JSON.stringify({
          imports: {
            // These relative paths are for Deno native resolution, not browser/SSR
            "veryfront/router": "./src/react/router/index.tsx",
            "veryfront/head": "./src/react/head/index.tsx",
            "my-local-lib": "../external/lib.ts",
          },
        }),
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assert(!html.includes("Module not found"), "Should resolve framework imports correctly");
      assert(!html.includes("src/react/router"), "Should NOT use relative path from deno.json");
      assertStringIncludes(html, "Router works with deno.json", "Should render content");

      // Verify no errors about missing modules at relative paths
      // The filter checks for patterns indicating the relative path from deno.json
      // is being used instead of the framework path. Note: "framework-src/react/router"
      // in debug logs is fine - we're looking for "./src/react/router" errors.
      const moduleErrors = server.logs.filter((l) =>
        l.includes("Missing module") ||
        l.includes("./src/react/router") ||
        l.includes("./src/react/head") ||
        l.includes("Could not resolve ./src") ||
        (l.includes("error") && l.toLowerCase().includes("src/react/router") &&
          !l.includes("framework-src"))
      );
      assertEquals(
        moduleErrors.length,
        0,
        `Should have no module errors: ${moduleErrors.join("\n")}`,
      );
    });
  });

  // Regression test: Ensure HMR doesn't trigger for cache file writes
  // Issue: .cache/veryfront-http-bundle/ file writes were triggering HMR updates
  // causing page flashing with hundreds of unnecessary re-renders.
  it("should not log excessive HMR updates on initial page load", async () => {
    const projectDir = await createTestProject(
      "hmr-cache-filter-test",
      `
import { Head } from "veryfront/head";
import { useRouter } from "veryfront/router";

export default function Home() {
  const router = useRouter();
  return (
    <>
      <Head><title>HMR Test</title></Head>
      <div id="content">
        <h1>HMR Cache Filter Test</h1>
        <p>Path: {router.pathname}</p>
      </div>
    </>
  );
}
`,
    );

    await withServer(projectDir, async (server) => {
      // Clear logs before the request
      server.logs.length = 0;

      // Make initial request - this populates the HTTP bundle cache
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      assertEquals(response.status, 200, "Should return 200");

      // Wait a bit for any cache writes and potential HMR triggers
      await new Promise((r) => setTimeout(r, 500));

      // Count HMR-related log entries for .cache paths
      const cacheHmrLogs = server.logs.filter((l) =>
        l.includes(".cache") && (l.includes("HMR") || l.includes("reload") || l.includes("update"))
      );

      // There should be minimal or no HMR activity for cache files
      // Allow some tolerance (e.g., up to 5) but catch the hundreds we saw before
      assert(
        cacheHmrLogs.length < 10,
        `Should not have excessive HMR updates for cache files. Found ${cacheHmrLogs.length} entries:\n${
          cacheHmrLogs.slice(0, 5).join("\n")
        }`,
      );
    });
  });

  // Test: Relative imports from pages to components directory
  it("should handle page importing component from ../components/", async () => {
    const projectDir = await createTestProject(
      "relative-component-import-test",
      `
import MyComponent from "../components/MyComponent";

export default function Home() {
  return (
    <div id="page">
      <h1>Page with Component</h1>
      <MyComponent />
    </div>
  );
}
`,
      {
        "components/MyComponent.tsx": `
export default function MyComponent() {
  return <div id="my-component">Component works!</div>;
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, "my-component", "Should render component");
      assertStringIncludes(html, "Component works!", "Component content should be present");
    });
  });

  // Test: Deeply nested relative imports (multi-level ../ paths)
  it("should handle deeply nested relative imports with multiple levels", async () => {
    const projectDir = await createTestProject(
      "deep-relative-import-test",
      `export default function Placeholder() { return null; }`, // Placeholder, we use additionalFiles for the real page
      {
        "pages/admin/settings/index.tsx": `
import Button from "../../../components/ui/Button";
import { formatDate } from "../../../lib/utils/date";

export default function SettingsPage() {
  return (
    <div id="settings-page">
      <h1>Settings</h1>
      <p id="date">{formatDate()}</p>
      <Button />
    </div>
  );
}
`,
        "components/ui/Button.tsx": `
export default function Button() {
  return <button id="ui-button">Click me</button>;
}
`,
        "lib/utils/date.ts": `
export function formatDate() {
  return "2024-01-01";
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/admin/settings`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, "settings-page", "Should render settings page");
      assertStringIncludes(html, "ui-button", "Should render Button component from deep path");
      assertStringIncludes(html, "2024-01-01", "Should render formatted date from lib/utils");
    });
  });

  // Test: Same-directory relative imports (./)
  it("should handle same-directory relative imports with ./", async () => {
    const projectDir = await createTestProject(
      "same-dir-import-test",
      `export default function Placeholder() { return null; }`,
      {
        "pages/dashboard/index.tsx": `
import { DashboardHeader } from "./header";
import { DashboardStats } from "./stats";

export default function Dashboard() {
  return (
    <div id="dashboard">
      <DashboardHeader />
      <DashboardStats />
    </div>
  );
}
`,
        "pages/dashboard/header.tsx": `
export function DashboardHeader() {
  return <h1 id="dashboard-header">Dashboard</h1>;
}
`,
        "pages/dashboard/stats.tsx": `
export function DashboardStats() {
  return <div id="dashboard-stats">Stats: 42</div>;
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/dashboard`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, "dashboard-header", "Should render header from same directory");
      assertStringIncludes(html, "dashboard-stats", "Should render stats from same directory");
    });
  });

  // Test: Mixed relative and @/ alias imports in same file
  it("should handle mixed relative and @/ alias imports", async () => {
    const projectDir = await createTestProject(
      "mixed-import-test",
      `
import { Button } from "@/components/Button";
import { helper } from "../lib/helper";

export default function MixedPage() {
  return (
    <div id="mixed-page">
      <Button />
      <p id="helper-result">{helper()}</p>
    </div>
  );
}
`,
      {
        "components/Button.tsx": `
export function Button() {
  return <button id="alias-button">Alias Button</button>;
}
`,
        "lib/helper.ts": `
export function helper() {
  return "helper-works";
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, "alias-button", "Should render @/ aliased component");
      assertStringIncludes(html, "helper-works", "Should render relative imported helper");
    });
  });

  // Test: Chained relative imports (component imports another component)
  it("should handle chained relative imports between components", async () => {
    const projectDir = await createTestProject(
      "chained-import-test",
      `
import { Card } from "../components/Card";

export default function CardPage() {
  return (
    <div id="card-page">
      <Card title="Test Card" />
    </div>
  );
}
`,
      {
        "components/Card.tsx": `
import { CardHeader } from "./CardHeader";
import { CardBody } from "./CardBody";

export function Card({ title }: { title: string }) {
  return (
    <div id="card">
      <CardHeader title={title} />
      <CardBody />
    </div>
  );
}
`,
        "components/CardHeader.tsx": `
export function CardHeader({ title }: { title: string }) {
  return <h2 id="card-header">{title}</h2>;
}
`,
        "components/CardBody.tsx": `
export function CardBody() {
  return <div id="card-body">Card content here</div>;
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, "card-header", "Should render chained CardHeader");
      assertStringIncludes(html, "card-body", "Should render chained CardBody");
      assertStringIncludes(html, "Test Card", "Should pass props through chain");
    });
  });

  // Test: Index file resolution (import directory resolves to index.ts)
  it("should resolve directory imports to index files", async () => {
    const projectDir = await createTestProject(
      "index-resolution-test",
      `
import { utils } from "../lib/utils";
import { Button } from "../components/ui";

export default function IndexPage() {
  return (
    <div id="index-page">
      <p id="utils-result">{utils.format("test")}</p>
      <Button />
    </div>
  );
}
`,
      {
        "lib/utils/index.ts": `
export const utils = {
  format: (str: string) => \`formatted-\${str}\`,
};
`,
        "components/ui/index.tsx": `
export { Button } from "./Button";
`,
        "components/ui/Button.tsx": `
export function Button() {
  return <button id="index-button">Index Button</button>;
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, "formatted-test", "Should resolve lib/utils to index.ts");
      assertStringIncludes(html, "index-button", "Should resolve components/ui to index.tsx");
    });
  });

  // Test: Re-exports (export * from)
  it("should handle re-exports with export * from", async () => {
    const projectDir = await createTestProject(
      "reexport-test",
      `
import { add, multiply, PI } from "../lib/math";

export default function MathPage() {
  return (
    <div id="math-page">
      <p id="add-result">{add(2, 3)}</p>
      <p id="multiply-result">{multiply(4, 5)}</p>
      <p id="pi-result">{PI}</p>
    </div>
  );
}
`,
      {
        "lib/math/index.ts": `
export * from "./operations";
export * from "./constants";
`,
        "lib/math/operations.ts": `
export function add(a: number, b: number) { return a + b; }
export function multiply(a: number, b: number) { return a * b; }
`,
        "lib/math/constants.ts": `
export const PI = 3.14159;
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, ">5<", "Should have add(2,3) = 5");
      assertStringIncludes(html, ">20<", "Should have multiply(4,5) = 20");
      assertStringIncludes(html, "3.14159", "Should have PI constant");
    });
  });

  // Test: Layout with relative imports
  it("should handle layout files with relative imports", async () => {
    const projectDir = await createTestProject(
      "layout-relative-import-test",
      `
export default function LayoutTestPage() {
  return <div id="layout-test-content">Page Content</div>;
}
`,
      {
        "pages/layout.tsx": `
import { Header } from "../components/Header";
import { Footer } from "../components/Footer";

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <div id="layout-wrapper">
      <Header />
      <main>{children}</main>
      <Footer />
    </div>
  );
}
`,
        "components/Header.tsx": `
export function Header() {
  return <header id="layout-header">Site Header</header>;
}
`,
        "components/Footer.tsx": `
export function Footer() {
  return <footer id="layout-footer">Site Footer</footer>;
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(
        html,
        "layout-header",
        "Should render Header from layout's relative import",
      );
      assertStringIncludes(
        html,
        "layout-footer",
        "Should render Footer from layout's relative import",
      );
      assertStringIncludes(html, "layout-test-content", "Should render page content");
    });
  });

  // Test: Client components with "use client" directive
  it("should handle client components with use client directive", async () => {
    const projectDir = await createTestProject(
      "use-client-test",
      `
"use client";
import { useState, useEffect } from "react";

export default function ClientPage() {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  return (
    <div id="client-page">
      <h1>Client Component</h1>
      <p>Mounted: {mounted ? "yes" : "no"}</p>
    </div>
  );
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "client-page", "Should render client component");
      assertStringIncludes(html, "Client Component", "Should render heading");
      assert(!html.includes("Invalid hook call"), "Should not have hook errors in HTML");

      const errors = server.logs.filter((l) =>
        l.includes("Invalid hook call") || l.includes("more than one copy of React")
      );
      assertEquals(errors.length, 0, "Should have no React errors");
    });
  });

  it("should hydrate app-router client pages interactively in the compiled binary", async () => {
    const projectDir = await makeTempDir({ prefix: "vf-e2e-binary-browser-hydration-" });

    await Deno.writeTextFile(
      join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "test-binary-browser-hydration",
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        },
        null,
        2,
      ),
    );

    await configureBrowserEsmProject(projectDir, {
      experimental: { rsc: true },
    });

    await Deno.mkdir(join(projectDir, "app"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "app", "layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>
        <header id="server-layout-header">Server layout header</header>
        <main id="server-layout-main">{children}</main>
      </body>
    </html>
  );
}
`,
    );
    await Deno.writeTextFile(
      join(projectDir, "app", "page.tsx"),
      `
"use client";
import { useEffect, useState } from "react";

export default function ClientPage() {
  const [count, setCount] = useState(0);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  return (
    <button
      id="counter"
      data-hydrated={hydrated ? "yes" : "no"}
      onClick={() => setCount((value) => value + 1)}
    >
      Count: {count}
    </button>
  );
}
`,
    );

    await withServer(projectDir, async (server) => {
      await withBrowserPageAgainstServer(server, async ({ page, diagnostics }) => {
        await assertCounterHydration(page, {
          expectedStrategy: "rsc-module",
          expectedPagePath: "app/page.tsx",
          expectedModulePath: "/_veryfront/rsc/module",
          expectedCounterCount: 1,
          assertBeforeClick: async () => {
            assertEquals(await page.textContent("#server-layout-header"), "Server layout header");
            assertEquals(await page.locator("#server-layout-main #counter").count(), 1);
          },
          assertAfterClick: async () => {
            assertEquals(await page.textContent("#server-layout-header"), "Server layout header");
            assertEquals(await page.locator("#server-layout-main #counter").count(), 1);
          },
        });

        assertNoBrowserHydrationErrors(diagnostics, "Unexpected hydration errors");
        assertNoServerLogErrors(
          server,
          ["Invalid hook call", "more than one copy of React", "Page hydration failed"],
          "Unexpected server errors",
        );
      });
    });
  });

  it("hydrates a page rendered in the project worker inside an html layout", async () => {
    const projectDir = await createTestProject("app-worker-html-layout", "", {
      "app/layout.tsx": `export const metadata = { title: "Worker layout" };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="de">
      <body className="own">
        <header id="layout-header">Header</header>
        <main id="layout-main">{children}</main>
        <footer id="layout-footer">Footer</footer>
      </body>
    </html>
  );
}
`,
      "app/page.tsx": `"use client";
import { useEffect, useState } from "react";
export function getServerData() {
  return { props: { greeting: "hello-from-server-data" } };
}
export default function ClientPage({ greeting }: { greeting?: string }) {
  const [count, setCount] = useState(0);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return (
    <section>
      <p id="greeting">{greeting ?? "MISSING"}</p>
      <button
        id="counter"
        data-hydrated={hydrated ? "yes" : "no"}
        onClick={() => setCount((value) => value + 1)}
      >
        Count: {count}
      </button>
    </section>
  );
}
`,
    });
    await Deno.remove(join(projectDir, "pages"), { recursive: true });
    await configureBrowserEsmProject(projectDir, { router: "app" });

    await withServer(
      projectDir,
      async (server) => {
        await withBrowserPageAgainstServer(server, async ({ page, diagnostics }) => {
          const assertLayoutAndData = async () => {
            assertEquals(await page.textContent("#layout-header"), "Header");
            assertEquals(await page.textContent("#layout-footer"), "Footer");
            assertEquals(await page.textContent("#greeting"), "hello-from-server-data");
            assertEquals(await page.locator("#layout-main #counter").count(), 1);
            assertEquals(await page.getAttribute("html", "lang"), "de");
          };
          await assertCounterHydration(page, {
            expectedCounterCount: 1,
            assertBeforeClick: assertLayoutAndData,
            assertAfterClick: assertLayoutAndData,
          });
          assertNoBrowserHydrationErrors(diagnostics);
        });
      },
      "production",
      {
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_DATA: "1",
        WORKER_ISOLATION_SSR: "1",
      },
    );
  });

  it("shows Head entries and metadata inside an html layout", async () => {
    const projectDir = await createTestProject("app-worker-html-head", "", {
      "app/layout.tsx": `import { Head } from "veryfront/head";
const sample = "'</head><body class=sample></body>'";
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="de">
      <head>
        <title>Authored</title>
        <Head><meta name="from-layout" content="yes" /></Head>
        <script type="text/plain" dangerouslySetInnerHTML={{ __html: sample }} />
      </head>
      <body className="own"><main id="layout-main">{children}</main></body>
    </html>
  );
}
`,
      "app/page.tsx": `"use client";
import { useEffect, useState } from "react";
import { Head } from "veryfront/head";
export default function ClientPage() {
  const [count, setCount] = useState(0);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return (
    <section>
      <Head><title>{"Clicks " + count}</title></Head>
      <button
        id="counter"
        data-hydrated={hydrated ? "yes" : "no"}
        onClick={() => setCount((value) => value + 1)}
      >
        Count: {count}
      </button>
    </section>
  );
}
`,
      "app/plain/page.tsx": `export default function Page() { return <p id="plain">plain</p>; }\n`,
      "app/about/page.mdx": `---
title: About us
description: Who we are
---

# About
`,
    });
    await Deno.remove(join(projectDir, "pages"), { recursive: true });
    await configureBrowserEsmProject(projectDir, { router: "app" });

    await withServer(
      projectDir,
      async (server) => {
        await withBrowserPageAgainstServer(server, async ({ page, diagnostics }) => {
          const assertHead = async (title: string) => {
            await page.waitForFunction((expected: string) => document.title === expected, title);
            assertEquals(await page.locator("title").count(), 1);
            assertEquals(await page.locator('head > meta[name="from-layout"]').count(), 1);
            assertEquals(await page.getAttribute("body", "class"), "own");
            assertEquals(
              await page.locator("head > script").first().textContent(),
              "'</head><body class=sample></body>'",
            );
          };
          await assertCounterHydration(page, {
            expectedCounterCount: 1,
            assertBeforeClick: () => assertHead("Clicks 0"),
            assertAfterClick: () => assertHead("Clicks 1"),
          });
          await page.goto(new URL("/plain", page.url()).href);
          await assertHead("Authored");
          await page.goto(new URL("/about", page.url()).href);
          await assertHead("About us");
          assertEquals(
            await page.getAttribute('head > meta[name="description"]', "content"),
            "Who we are",
          );
          assertNoBrowserHydrationErrors(diagnostics);
        });
      },
      "production",
      {
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_DATA: "1",
        WORKER_ISOLATION_SSR: "1",
      },
    );
  });

  it("renders async server components", async () => {
    const page = (body: string) =>
      `import { Head } from "veryfront/head";
const load = () => new Promise<string>((resolve) => setTimeout(() => resolve("loaded"), 5));
${body}`;
    const projectDir = await createTestProject("app-async-components", "", {
      "app/layout.tsx": `export default function RootLayout({ children }) {
  return <div id="layout">{children}</div>;
}
`,
      "app/page.tsx": page(
        `export default async function Page() {
  return <p id="page">page {await load()}</p>;
}
`,
      ),
      "app/child/page.tsx": page(
        `async function Child() {
  return <b id="child">child {await load()}</b>;
}
export default function Page() {
  return <main><Head><title>Async child</title></Head><Child /></main>;
}
`,
      ),
      "app/suspense/page.tsx": page(
        `import { Suspense } from "react";
async function Child() {
  return <b id="suspense-child">suspense {await load()}</b>;
}
export default function Page() {
  return <Suspense fallback={<p>Loading</p>}><Child /></Suspense>;
}
`,
      ),
      "app/sync/page.tsx": `export default function Page() { return <p id="sync">sync</p>; }\n`,
      "app/broken/page.tsx": page(
        `export default async function Page() {
  await load();
  throw new Error("page failed");
}
`,
      ),
    });
    await Deno.remove(join(projectDir, "pages"), { recursive: true });

    await withServer(projectDir, async (server) => {
      const [index, child, suspense, sync] = await Promise.all(
        ["/", "/child", "/suspense", "/sync"].map((path) => fetchOkHtml(server, path)),
      );
      assertStringIncludes(stripReactSSRMarkers(index!), '<p id="page">page loaded</p>');
      assertStringIncludes(stripReactSSRMarkers(child!), '<b id="child">child loaded</b>');
      assertStringIncludes(
        stripReactSSRMarkers(suspense!),
        '<b id="suspense-child">suspense loaded</b>',
      );
      assertEquals(child!.match(/<title\b/g)?.length, 1);
      assertMatch(child!, /<title[^>]*>Async child<\/title>/);
      assertStringIncludes(sync!, '<p id="sync">sync</p>');

      const broken = await fetch(`http://127.0.0.1:${server.port}/broken`);
      await broken.text();
      assertEquals(broken.status, 500);
    }, "production");
  });

  it("should render app-router layouts using veryfront/router and veryfront/context in the compiled binary", async () => {
    const projectDir = await makeTempDir({ prefix: "vf-e2e-binary-app-router-hooks-" });

    await Deno.writeTextFile(
      join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "test-binary-app-router-hooks",
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        },
        null,
        2,
      ),
    );

    await Deno.writeTextFile(
      join(projectDir, "veryfront.config.ts"),
      `export default {
  fs: { type: "local" },
  experimental: { rsc: true }
};`,
    );

    await Deno.mkdir(join(projectDir, "app"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "app", "layout.tsx"),
      `
import { Head } from "veryfront/head";
import { useRouter } from "veryfront/router";
import { usePageContext } from "veryfront/context";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const ctx = usePageContext();

  return (
    <html lang="en">
      <body>
        <Head><title>{ctx?.frontmatter?.title || "fallback"}</title></Head>
        <div id="app-router-layout">
          <header id="app-router-header">
            Layout path: {router.pathname} / Title: {ctx?.frontmatter?.title || "none"}
          </header>
          <main>{children}</main>
        </div>
      </body>
    </html>
  );
}
`,
    );
    await Deno.writeTextFile(
      join(projectDir, "app", "page.tsx"),
      `
export const frontmatter = {
  title: "App Router Hooks",
};

export default function HomePage() {
  return <div id="app-router-page">App router page content</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, "app-router-layout", "Should render app-router layout");
      assertStringIncludes(html, "app-router-header", "Should render app-router header");
      assertStringIncludes(
        html,
        "App router page content",
        "Should render app-router page content",
      );
      assertMatch(
        html,
        /Layout path:\s*<!-- -->\/<!-- -->\s*\/\s*Title:\s*<!-- -->(?:App Router Hooks|none)/,
        "Should render router pathname and keep usePageContext available in the layout",
      );

      const frameworkErrors = server.logs.filter((l) =>
        l.includes("Component has missing dependencies") ||
        l.includes("../runtime/core.ts") ||
        l.includes("Missing dependencies detected") ||
        l.includes("Render failed")
      );
      assertEquals(
        frameworkErrors.length,
        0,
        `Should have no framework dependency errors: ${frameworkErrors.join("\n")}`,
      );
    });
  });

  it("should hydrate pages-router client pages under an explicit dependency CSP", async () => {
    const projectDir = await createTestProject(
      "pages-browser-csp-hydration",
      `
import { useEffect, useState } from "react";

export default function HomePage() {
  const [count, setCount] = useState(0);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
  }, []);

  return (
    <button
      id="counter"
      data-hydrated={hydrated ? "yes" : "no"}
      onClick={() => setCount((value) => value + 1)}
      style={{
        backgroundColor: hydrated
          ? (count > 0 ? "rgb(22, 101, 52)" : "rgb(37, 99, 235)")
          : "rgb(156, 163, 175)",
        color: "rgb(255, 255, 255)",
        padding: String(12 + count) + "px",
        border: "none",
        borderRadius: "8px",
      }}
    >
      Count: {count}
    </button>
  );
}
`,
    );
    await configureBrowserEsmProject(projectDir);

    await withServer(projectDir, async (server) => {
      await withBrowserPageAgainstServer(server, async ({ page, response, diagnostics }) => {
        const csp = response?.headers()["content-security-policy"] ?? "";
        assert(
          new Set(getDirectiveSources(csp, "script-src")).has("https://esm.sh"),
          `Expected CSP to allow esm.sh scripts, got: ${csp}`,
        );
        assert(
          csp.includes("style-src-elem"),
          `Expected CSP to include style-src-elem, got: ${csp}`,
        );
        assert(
          !csp.includes("style-src 'self' 'unsafe-inline' 'nonce-"),
          `style-src should not mix unsafe-inline with a nonce, got: ${csp}`,
        );

        try {
          await assertCounterHydration(page, {
            assertBeforeClick: async () => {
              const initialBackground = await page.$eval(
                "#counter",
                (element) => globalThis.getComputedStyle(element).backgroundColor,
              );
              const initialPadding = await page.$eval(
                "#counter",
                (element) => globalThis.getComputedStyle(element).paddingTop,
              );
              assertEquals(initialBackground, "rgb(37, 99, 235)");
              assertEquals(initialPadding, "12px");
            },
            assertAfterClick: async () => {
              const clickedBackground = await page.$eval(
                "#counter",
                (element) => globalThis.getComputedStyle(element).backgroundColor,
              );
              const clickedPadding = await page.$eval(
                "#counter",
                (element) => globalThis.getComputedStyle(element).paddingTop,
              );
              assertEquals(clickedBackground, "rgb(22, 101, 52)");
              assertEquals(clickedPadding, "13px");
            },
          });
        } catch (error) {
          throw new Error(
            `${String(error)}\nBrowser diagnostics:\n${JSON.stringify(diagnostics, null, 2)}`,
            { cause: error },
          );
        }

        assertNoBrowserHydrationErrors(diagnostics);
        assertNoServerLogErrors(
          server,
          [
            "Page hydration failed",
            "Refused to load the script",
            "violates the following Content Security Policy directive",
          ],
          "Unexpected server/browser CSP errors",
        );
      });
    });
  });

  it("should allow hydrated client inline styles under an explicit dependency CSP", async () => {
    const projectDir = await createTestProject(
      "pages-browser-csp-inline-style",
      `
import { useEffect, useState } from "react";

export default function HomePage() {
  const [hydrated, setHydrated] = useState(false);
  const [backgroundColor, setBackgroundColor] = useState("rgb(255, 0, 0)");

  useEffect(() => {
    setHydrated(true);
    setBackgroundColor("rgb(0, 128, 0)");
  }, []);

  return (
    <div
      id="styled-box"
      data-hydrated={hydrated ? "yes" : "no"}
      style={{ backgroundColor, padding: "12px" }}
    >
      Styled Box
    </div>
  );
}
`,
    );
    await configureBrowserEsmProject(projectDir);

    await withServer(projectDir, async (server) => {
      await withBrowserPageAgainstServer(server, async ({ page, response, diagnostics }) => {
        try {
          await page.waitForSelector('#styled-box[data-hydrated="yes"]');
        } catch (error) {
          throw new Error(
            `${String(error)}\nBrowser diagnostics:\n${JSON.stringify(diagnostics, null, 2)}`,
            { cause: error },
          );
        }

        const csp = response?.headers()["content-security-policy"] ?? "";
        const styleSources = getDirectiveSources(csp, "style-src");
        assert(
          csp.includes("style-src 'self' 'unsafe-inline'"),
          `Expected CSP to allow inline styles, got: ${csp}`,
        );
        assert(
          !styleSources.some((source) => source.startsWith("'nonce-")),
          `style-src should not include a nonce when unsafe-inline is enabled, got: ${csp}`,
        );

        const styles = await page.evaluate(() => {
          const el = document.querySelector("#styled-box");
          if (!(el instanceof HTMLElement)) return null;
          const computed = getComputedStyle(el);
          return {
            backgroundColor: computed.backgroundColor,
            paddingTop: computed.paddingTop,
          };
        });

        assert(styles !== null, "Expected styled element to exist");
        assertEquals(styles.backgroundColor, "rgb(0, 128, 0)");
        assertEquals(styles.paddingTop, "12px");

        assertNoBrowserHydrationErrors(diagnostics);
        assertNoServerLogErrors(
          server,
          [
            "Page hydration failed",
            "Content Security Policy",
            "violates the following Content Security Policy directive",
          ],
          "Unexpected server/browser CSP errors",
        );
      });
    });
  });

  // Test: Multiple pages accessing same framework import
  it("should handle multiple pages with same framework imports", async () => {
    const projectDir = await createTestProject(
      "multi-page-test",
      `
import { useRouter } from "veryfront/router";

export default function Home() {
  const router = useRouter();
  return <div id="home">Home: {router.pathname}</div>;
}
`,
      {
        "pages/about.tsx": `
import { useRouter } from "veryfront/router";

export default function About() {
  const router = useRouter();
  return <div id="about">About: {router.pathname}</div>;
}
`,
        "pages/contact.tsx": `
import { useRouter } from "veryfront/router";
import { Head } from "veryfront/head";

export default function Contact() {
  const router = useRouter();
  return (
    <>
      <Head><title>Contact</title></Head>
      <div id="contact">Contact: {router.pathname}</div>
    </>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      // Test all three pages
      const homeRes = await fetch(`http://127.0.0.1:${server.port}/`);
      const aboutRes = await fetch(`http://127.0.0.1:${server.port}/about`);
      const contactRes = await fetch(`http://127.0.0.1:${server.port}/contact`);

      assertEquals(homeRes.status, 200, "Home should return 200");
      assertEquals(aboutRes.status, 200, "About should return 200");
      assertEquals(contactRes.status, 200, "Contact should return 200");

      const homeHtml = await homeRes.text();
      const aboutHtml = await aboutRes.text();
      const contactHtml = await contactRes.text();

      assertStringIncludes(homeHtml, "Home:", "Home should render");
      assertStringIncludes(aboutHtml, "About:", "About should render");
      assertStringIncludes(contactHtml, "Contact:", "Contact should render");

      // Verify no dual React errors across all pages
      const errors = server.logs.filter((l) =>
        l.includes("Invalid hook call") || l.includes("more than one copy of React")
      );
      assertEquals(errors.length, 0, "Should have no React errors across pages");
    });
  });

  // Test: MDX with custom components defined in same file
  it("should handle MDX with inline components", async () => {
    const projectDir = await createTestProject(
      "mdx-inline-components-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/docs/intro.mdx": `
export function Callout({ children }) {
  return <div className="callout" id="custom-callout">{children}</div>;
}

# Introduction

Welcome to our documentation.

<Callout>
  This is an important note!
</Callout>

Continue reading below.
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/docs/intro`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "Introduction", "Should render heading");
      assertStringIncludes(html, "custom-callout", "Should render custom component");
      assertStringIncludes(html, "important note", "Should render callout content");
    });
  });

  // Test: Nested static routes with dynamic segment
  it("should handle nested routes with single dynamic segment", async () => {
    const projectDir = await createTestProject(
      "nested-dynamic-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/projects/[id].tsx": `
export default function ProjectPage({ params }: { params: { id: string } }) {
  return (
    <div id="project-page">
      <h1>Project Page</h1>
      <p>Project ID: {params?.id || "unknown"}</p>
    </div>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/projects/my-project-123`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "project-page", "Should render project page");
      assertStringIncludes(html, "Project Page", "Should render heading");
    });
  });

  // Test: API route with different response types
  it("should handle API routes with custom status codes", async () => {
    const projectDir = await createTestProject(
      "api-status-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/api/status.ts": `
export function GET() {
  return new Response(JSON.stringify({ status: "ok", code: 201 }), {
    status: 201,
    headers: { "Content-Type": "application/json" }
  });
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/status`);
      assertEquals(
        response.status,
        201,
        `Should return custom status 201\n${server.logs.join("").slice(-16000)}`,
      );

      const json = await response.json();
      assertEquals(json.status, "ok", "Should return ok status");
      assertEquals(json.code, 201, "Should return code in body");
    });
  });

  // Test: Page with CSS module import (if supported)
  it("should handle pages with inline styles object", async () => {
    const projectDir = await createTestProject(
      "styles-object-test",
      `
const styles = {
  container: { backgroundColor: '#f0f0f0', padding: '20px' },
  heading: { color: '#333', fontSize: '24px' },
  text: { color: '#666' }
};

export default function StyledPage() {
  return (
    <div style={styles.container} id="styled-container">
      <h1 style={styles.heading}>Styled Heading</h1>
      <p style={styles.text}>Styled text content</p>
    </div>
  );
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "styled-container", "Should render styled container");
      assertStringIncludes(html, "Styled Heading", "Should render heading");
      assertStringIncludes(html, "background-color", "Should include inline styles");
    });
  });

  // Test: Error boundary with reset functionality
  it("should handle error.tsx with error details", async () => {
    const projectDir = await createTestProject(
      "error-details-test",
      `
export default function Home() {
  return <div>Home Page</div>;
}
`,
      {
        "pages/throws.tsx": `
export default function ThrowsPage() {
  throw new Error("Test error message");
}
`,
        "pages/error.tsx": `
"use client";
export default function ErrorBoundary({ error }: { error: Error }) {
  return (
    <div id="error-boundary">
      <h1>Error Caught</h1>
      <p id="error-message">Message: {error?.message || "Unknown error"}</p>
    </div>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/throws`);
      // Error pages might return 200 or 500 depending on implementation
      assert(response.status === 200 || response.status === 500, "Should return 200 or 500");
    });
  });

  // Test: app provider defined in veryfront.config.ts instead of file convention
  // Regression test: User reported bug when using config-based app/layout providers
  it("should render app provider defined in veryfront.config.ts", async () => {
    const projectDir = await makeTempDir({ prefix: "vf-e2e-config-app-test-" });

    await Deno.writeTextFile(
      join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "test-config-app",
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        },
        null,
        2,
      ),
    );

    // Config-based app provider (NOT using file convention)
    await Deno.writeTextFile(
      join(projectDir, "veryfront.config.ts"),
      `export default {
  fs: { type: "local" },
  app: "lib/providers/CustomApp.tsx"
};`,
    );

    await Deno.mkdir(join(projectDir, "lib/providers"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "lib/providers/CustomApp.tsx"),
      `
export default function CustomApp({ children }: { children: React.ReactNode }) {
  return (
    <div id="config-app-wrapper" data-testid="config-app">
      <header id="config-app-header">Config App Header</header>
      {children}
    </div>
  );
}
`,
    );

    await Deno.mkdir(join(projectDir, "pages"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "pages/index.tsx"),
      `
export default function Home() {
  return <div id="page-content">Home page with config app</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(
        html,
        "config-app-wrapper",
        "Should have app wrapper from config-based provider",
      );
      assertStringIncludes(html, "Config App Header", "Should render config app header");
      assertStringIncludes(html, "Home page with config app", "Should render page content");

      const errors = server.logs.filter((l) =>
        l.includes("Invalid hook call") ||
        l.includes("Module not found") ||
        l.includes("Cannot find") ||
        l.includes("app provider")
      );
      assertEquals(errors.length, 0, `Should have no errors: ${errors.join("\n")}`);
    });
  });

  // Test: layout defined in veryfront.config.ts instead of file convention
  it("should render layout defined in veryfront.config.ts", async () => {
    const projectDir = await makeTempDir({ prefix: "vf-e2e-config-wrap-test-" });

    await Deno.writeTextFile(
      join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "test-config-layout",
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        },
        null,
        2,
      ),
    );

    // Config-based layout (NOT using file convention pages/layout.tsx)
    await Deno.writeTextFile(
      join(projectDir, "veryfront.config.ts"),
      `export default {
  fs: { type: "local" },
  layout: "lib/layouts/MainLayout.tsx"
};`,
    );

    await Deno.mkdir(join(projectDir, "lib/layouts"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "lib/layouts/MainLayout.tsx"),
      `
import { Head } from "veryfront/head";

export default function MainLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Head><title>Config Layout Test</title></Head>
      <div id="config-layout-wrapper">
        <header id="config-layout-header">Config Layout Header</header>
        <main id="config-layout-main">{children}</main>
        <footer id="config-layout-footer">Config Layout Footer</footer>
      </div>
    </>
  );
}
`,
    );

    await Deno.mkdir(join(projectDir, "pages"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "pages/index.tsx"),
      `
export default function Home() {
  return <div id="page-content">Home page with config layout</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, "config-layout-wrapper", "Should have layout wrapper from config");
      assertStringIncludes(html, "Config Layout Header", "Should render config layout header");
      assertStringIncludes(html, "Config Layout Footer", "Should render config layout footer");
      assertStringIncludes(
        html,
        "Home page with config layout",
        "Should render page content inside layout",
      );

      // Filter for actual errors, not debug-level layout discovery logs
      // Debug logs use '·' indicator, errors use '✖'
      const errors = server.logs.filter((l) =>
        !l.includes("Silent failure") &&
        !l.includes("stat layout candidate failed") &&
        !l.includes("stat nested tsx/jsx layout failed") &&
        (l.includes("Invalid hook call") ||
          l.includes("Module not found") ||
          l.includes("Cannot find") ||
          (l.includes("layout") && l.includes("failed") && !l.includes(" · ")))
      );
      assertEquals(errors.length, 0, `Should have no errors: ${errors.join("\n")}`);
    });
  });

  // Test: both app AND layout defined in veryfront.config.ts
  it("should render both app and layout defined in veryfront.config.ts", async () => {
    const projectDir = await makeTempDir({ prefix: "vf-e2e-config-both-test-" });

    await Deno.writeTextFile(
      join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "test-config-both",
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        },
        null,
        2,
      ),
    );

    // Both app and layout defined in config
    await Deno.writeTextFile(
      join(projectDir, "veryfront.config.ts"),
      `export default {
  fs: { type: "local" },
  app: "lib/AppProvider.tsx",
  layout: "lib/RootLayout.tsx"
};`,
    );

    await Deno.mkdir(join(projectDir, "lib"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "lib/AppProvider.tsx"),
      `
export default function AppProvider({ children }: { children: React.ReactNode }) {
  return (
    <div id="config-app-root" data-provider="app">
      <div id="app-banner">App Provider Banner</div>
      {children}
    </div>
  );
}
`,
    );

    await Deno.writeTextFile(
      join(projectDir, "lib/RootLayout.tsx"),
      `
import { Head } from "veryfront/head";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Head><title>Config App + Layout</title></Head>
      <div id="config-layout-container">
        <header id="layout-header">Layout Header</header>
        <main>{children}</main>
      </div>
    </>
  );
}
`,
    );

    await Deno.mkdir(join(projectDir, "pages"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "pages/index.tsx"),
      `
export default function Home() {
  return <div id="page-content">Page with config app and layout</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, "config-app-root", "Should have app wrapper from config");
      assertStringIncludes(html, "App Provider Banner", "Should render app banner");
      assertStringIncludes(
        html,
        "config-layout-container",
        "Should have layout container from config",
      );
      assertStringIncludes(html, "Layout Header", "Should render layout header");
      assertStringIncludes(html, "Page with config app and layout", "Should render page content");

      const errors = server.logs.filter((l) =>
        l.includes("Invalid hook call") ||
        l.includes("Module not found") ||
        l.includes("Cannot find")
      );
      assertEquals(errors.length, 0, `Should have no errors: ${errors.join("\n")}`);
    });
  });

  // Test: config-based layout with useRouter hook (test framework imports work in config layouts)
  it("should handle config layout with framework hooks", async () => {
    const projectDir = await makeTempDir({ prefix: "vf-e2e-config-layout-hooks-test-" });

    await Deno.writeTextFile(
      join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "test-config-layout-hooks",
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        },
        null,
        2,
      ),
    );

    await Deno.writeTextFile(
      join(projectDir, "veryfront.config.ts"),
      `export default {
  fs: { type: "local" },
  layout: "layouts/HooksLayout.tsx"
};`,
    );

    await Deno.mkdir(join(projectDir, "layouts"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "layouts/HooksLayout.tsx"),
      `
import { useRouter } from "veryfront/router";
import { Head } from "veryfront/head";
import { usePageContext } from "veryfront/context";

export default function HooksLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const ctx = usePageContext();

  return (
    <>
      <Head><title>Hooks Layout</title></Head>
      <div id="hooks-layout">
        <nav id="hooks-nav">
          <span id="pathname">Path: {router.pathname}</span>
        </nav>
        <main>{children}</main>
      </div>
    </>
  );
}
`,
    );

    await Deno.mkdir(join(projectDir, "pages"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "pages/index.tsx"),
      `
export default function Home() {
  return <div id="page-content">Home with hooks layout</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(html, "hooks-layout", "Should render hooks layout");
      assertStringIncludes(html, "hooks-nav", "Should render nav");
      assertStringIncludes(html, "Home with hooks layout", "Should render page content");

      const hookErrors = server.logs.filter((l) =>
        l.includes("Invalid hook call") ||
        l.includes("more than one copy of React") ||
        l.includes("Module not found")
      );
      assertEquals(
        hookErrors.length,
        0,
        `Should have no hook/module errors: ${hookErrors.join("\n")}`,
      );
    });
  });

  // Test: Framework imports should work with layout components importing from veryfront/*
  // Uses layout.tsx pattern since component-from-page imports have separate build issues
  it("should handle layout importing framework modules with hooks", async () => {
    const projectDir = await createTestProject(
      "layout-framework-import-test",
      `
export default function Home() {
  return (
    <div id="page">
      <h1>Home Page</h1>
      <p>Content rendered inside layout</p>
    </div>
  );
}
`,
      {
        "pages/layout.tsx": `
import { useRouter } from "veryfront/router";
import { Head } from "veryfront/head";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  return (
    <>
      <Head><title>Layout with Router</title></Head>
      <div id="layout-wrapper">
        <header id="layout-header">
          <p>Layout pathname: {router.pathname}</p>
        </header>
        <main>{children}</main>
      </div>
    </>
  );
}
`,
      },
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, "Should return 200");
      assertStringIncludes(html, "layout-wrapper", "Should render layout");
      assertStringIncludes(html, "Layout pathname", "Should render router data from layout");
      assertStringIncludes(html, "Home Page", "Should render page content");
      assert(!html.includes("Module not found"), "Should resolve framework imports in layout");

      const hookErrors = server.logs.filter((l) =>
        l.includes("Invalid hook call") || l.includes("more than one copy of React")
      );
      assertEquals(hookErrors.length, 0, "Should have no React hook errors");
    });
  });

  // Test: Layout at components/layouts/ path via config (mirrors a production setup)
  // Regression test: layout at components/layouts/DefaultLayout.tsx was not found due to
  // path normalization double-stripping in getEntityInfo (components/ prefix matched, then
  // layouts/ prefix matched again, corrupting the path).
  it("should render layout from components/layouts/ via config", async () => {
    const projectDir = await makeTempDir({ prefix: "vf-e2e-components-layouts-test-" });

    await Deno.writeTextFile(
      join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "test-components-layouts",
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        },
        null,
        2,
      ),
    );

    await Deno.writeTextFile(
      join(projectDir, "veryfront.config.ts"),
      `export default {
  fs: { type: "local" },
  layout: "components/layouts/DefaultLayout.tsx"
};`,
    );

    await Deno.mkdir(join(projectDir, "components/layouts"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "components/layouts/DefaultLayout.tsx"),
      `
import { Head } from "veryfront/head";

export default function DefaultLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Head><title>Components Layout Test</title></Head>
      <div id="components-layout-wrapper">
        <header id="components-layout-header">Components Layout Header</header>
        <main id="components-layout-main">{children}</main>
        <footer id="components-layout-footer">Components Layout Footer</footer>
      </div>
    </>
  );
}
`,
    );

    await Deno.mkdir(join(projectDir, "pages"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "pages/index.tsx"),
      `
export default function Home() {
  return <div id="page-content">Page with components/layouts layout</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(
        html,
        "components-layout-wrapper",
        "Should have layout wrapper from components/layouts/",
      );
      assertStringIncludes(
        html,
        "Components Layout Header",
        "Should render layout header",
      );
      assertStringIncludes(
        html,
        "Components Layout Footer",
        "Should render layout footer",
      );
      assertStringIncludes(
        html,
        "Page with components/layouts layout",
        "Should render page content inside layout",
      );

      // Filter for actual errors, not debug-level layout discovery logs
      // Debug logs use '·' indicator, errors use '✖'
      const errors = server.logs.filter((l) =>
        !l.includes("Silent failure") &&
        !l.includes("stat layout candidate failed") &&
        !l.includes("stat nested tsx/jsx layout failed") &&
        (l.includes("not found") ||
          l.includes("Module not found") ||
          l.includes("Cannot find") ||
          (l.includes("layout") && l.includes("failed") && !l.includes(" · ")))
      );
      assertEquals(errors.length, 0, `Should have no layout errors: ${errors.join("\n")}`);
    });
  });

  // Test: Layout rendering in production mode
  // Regression test: split mode uses NODE_ENV=production and layout must still render
  it("should render layout correctly in production mode", async () => {
    const projectDir = await createTestProject(
      "layout-production-test",
      `
export default function Home() {
  return <div id="page-content">Production page content</div>;
}
`,
      {
        "pages/layout.tsx": `
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <div id="prod-layout-wrapper">
      <header id="prod-layout-header">Production Layout Header</header>
      <main>{children}</main>
      <footer id="prod-layout-footer">Production Layout Footer</footer>
    </div>
  );
}
`,
      },
    );

    await withServer(
      projectDir,
      async (server) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/`);
        const html = await response.text();

        assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
        assertStringIncludes(
          html,
          "prod-layout-wrapper",
          "Should have layout wrapper in production",
        );
        assertStringIncludes(html, "Production Layout Header", "Should render layout header");
        assertStringIncludes(html, "Production Layout Footer", "Should render layout footer");
        assertStringIncludes(html, "Production page content", "Should render page content");

        const criticalErrors = server.logs.filter((l) =>
          l.includes("FATAL") || l.includes("Unhandled") || l.includes("Invalid hook call")
        );
        assertEquals(
          criticalErrors.length,
          0,
          `Should have no critical errors: ${criticalErrors.join("\n")}`,
        );
      },
      "production",
    );
  });

  // Test: Config-based layout in production mode (closest to split:binary setup)
  // Regression test: In split:binary mode (production + config layout), the layout was not
  // rendered because config loading or layout resolution failed silently.
  it("should render config layout in production mode", async () => {
    const projectDir = await makeTempDir({ prefix: "vf-e2e-config-layout-prod-test-" });

    await Deno.writeTextFile(
      join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "test-config-layout-prod",
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        },
        null,
        2,
      ),
    );

    await Deno.writeTextFile(
      join(projectDir, "veryfront.config.ts"),
      `export default {
  fs: { type: "local" },
  layout: "components/layouts/MainLayout.tsx"
};`,
    );

    await Deno.mkdir(join(projectDir, "components/layouts"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "components/layouts/MainLayout.tsx"),
      `
import { Head } from "veryfront/head";

export default function MainLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Head><title>Config Layout Production</title></Head>
      <div id="config-prod-layout">
        <nav id="config-prod-nav">Navigation Bar</nav>
        <main id="config-prod-main">{children}</main>
        <footer id="config-prod-footer">Footer Content</footer>
      </div>
    </>
  );
}
`,
    );

    await Deno.mkdir(join(projectDir, "pages"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "pages/index.tsx"),
      `
export default function Home() {
  return <div id="page-content">Config layout in production</div>;
}
`,
    );

    await withServer(
      projectDir,
      async (server) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/`);
        const html = await response.text();

        assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
        assertStringIncludes(html, "config-prod-layout", "Should have config layout in production");
        assertStringIncludes(html, "Navigation Bar", "Should render nav from config layout");
        assertStringIncludes(html, "Footer Content", "Should render footer from config layout");
        assertStringIncludes(
          html,
          "Config layout in production",
          "Should render page content inside config layout",
        );

        // Filter for actual errors, not debug-level layout discovery logs
        // Debug logs use '·' indicator, errors use '✖'
        const errors = server.logs.filter((l) =>
          !l.includes("Silent failure") &&
          !l.includes("stat layout candidate failed") &&
          !l.includes("stat nested tsx/jsx layout failed") &&
          (l.includes("not found") ||
            l.includes("Module not found") ||
            l.includes("FATAL") ||
            (l.includes("layout") && l.includes("failed") && !l.includes(" · ")))
        );
        assertEquals(errors.length, 0, `Should have no errors: ${errors.join("\n")}`);
      },
      "production",
    );
  });

  // Test: MDX layout at components/layouts/ path via config
  // Tests the production pattern: config layout using .mdx file in components/layouts/
  it("should render MDX layout from components/layouts/ via config", async () => {
    const projectDir = await makeTempDir({ prefix: "vf-e2e-mdx-components-layout-test-" });

    await Deno.writeTextFile(
      join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "test-mdx-components-layout",
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        },
        null,
        2,
      ),
    );

    await Deno.writeTextFile(
      join(projectDir, "veryfront.config.ts"),
      `export default {
  fs: { type: "local" },
  layout: "components/layouts/DefaultLayout.mdx"
};`,
    );

    await Deno.mkdir(join(projectDir, "components/layouts"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "components/layouts/DefaultLayout.mdx"),
      `---
isLayout: true
---

<div id="mdx-layout-wrapper">
  <header id="mdx-layout-header">MDX Layout Header</header>
  <main>{props.children}</main>
  <footer id="mdx-layout-footer">MDX Layout Footer</footer>
</div>
`,
    );

    await Deno.mkdir(join(projectDir, "pages"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "pages/index.tsx"),
      `
export default function Home() {
  return <div id="page-content">Page inside MDX layout</div>;
}
`,
    );

    await withServer(projectDir, async (server) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/`);
      const html = await response.text();

      assertEquals(response.status, 200, `Should return 200, got ${response.status}`);
      assertStringIncludes(
        html,
        "mdx-layout-wrapper",
        "Should have MDX layout wrapper",
      );
      assertStringIncludes(html, "MDX Layout Header", "Should render MDX layout header");
      assertStringIncludes(html, "MDX Layout Footer", "Should render MDX layout footer");
      assertStringIncludes(
        html,
        "Page inside MDX layout",
        "Should render page content inside MDX layout",
      );
    });
  });

  // Test: Layout with nested page routes in production mode
  // Ensures layout wraps all pages, not just index, in production
  it("should render layout for nested routes in production mode", async () => {
    const projectDir = await createTestProject(
      "layout-nested-routes-prod-test",
      `
export default function Home() {
  return <div id="home-content">Home Page</div>;
}
`,
      {
        "pages/layout.tsx": `
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <div id="nested-prod-layout">
      <header id="nested-prod-header">Nested Production Header</header>
      <main>{children}</main>
    </div>
  );
}
`,
        "pages/about.tsx": `
export default function About() {
  return <div id="about-content">About Page Content</div>;
}
`,
        "pages/blog/index.tsx": `
export default function Blog() {
  return <div id="blog-content">Blog Page Content</div>;
}
`,
      },
    );

    await withServer(
      projectDir,
      async (server) => {
        // Test index page
        const homeRes = await fetch(`http://127.0.0.1:${server.port}/`);
        const homeHtml = await homeRes.text();
        assertEquals(homeRes.status, 200);
        assertStringIncludes(homeHtml, "nested-prod-layout", "Home should have layout");
        assertStringIncludes(
          homeHtml,
          "Nested Production Header",
          "Home should have layout header",
        );
        assertStringIncludes(homeHtml, "Home Page", "Home should render content");

        // Test about page
        const aboutRes = await fetch(`http://127.0.0.1:${server.port}/about`);
        const aboutHtml = await aboutRes.text();
        assertEquals(aboutRes.status, 200);
        assertStringIncludes(aboutHtml, "nested-prod-layout", "About should have layout");
        assertStringIncludes(aboutHtml, "About Page Content", "About should render content");

        // Test blog page
        const blogRes = await fetch(`http://127.0.0.1:${server.port}/blog`);
        const blogHtml = await blogRes.text();
        assertEquals(blogRes.status, 200);
        assertStringIncludes(blogHtml, "nested-prod-layout", "Blog should have layout");
        assertStringIncludes(blogHtml, "Blog Page Content", "Blog should render content");
      },
      "production",
    );
  });

  // Regression test: split-mode production must not fall back to local layout
  // files when the proxy omits its project identity and authentication context.
  it("should fail closed before loading a local layout when PROXY_MODE=1", async () => {
    const projectDir = await createTestProject(
      "proxy-mode-layout-test",
      `
export default function Home() {
  return <div id="page-content">Proxy mode page content</div>;
}
`,
      {
        "pages/layout.tsx": `
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <div id="proxy-layout-wrapper">
      <header id="proxy-layout-header">Proxy Mode Layout Header</header>
      <main>{children}</main>
      <footer id="proxy-layout-footer">Proxy Mode Layout Footer</footer>
    </div>
  );
}
`,
      },
    );
    await Deno.writeTextFile(join(projectDir, "veryfront.config.ts"), "export default {};");

    await withServer(
      projectDir,
      async (server) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/`);
        assertEquals(response.status, 502);
        assertEquals(await response.json(), {
          error: "Missing project context",
          detail: "x-project-slug header is required in proxy mode",
        });
      },
      "production",
      {
        PROXY_MODE: "1",
        PRODUCTION_MODE: "1",
        VERYFRONT_TRUST_FORWARDED_HEADERS: "1",
        VERYFRONT_API_BASE_URL: UNREACHABLE_LOCAL_PROXY_API_BASE_URL,
        VERYFRONT_API_INTERNAL_USER: "test-internal-user",
        VERYFRONT_API_INTERNAL_PASS: "test-internal-pass",
        VERYFRONT_API_TOKEN: "",
      },
    );
  });

  // Configured component layouts obey the same fail-closed proxy boundary.
  it("should fail closed before loading a configured layout when PROXY_MODE=1", async () => {
    const projectDir = await makeTempDir({ prefix: "vf-e2e-proxy-config-layout-test-" });

    await Deno.writeTextFile(
      join(projectDir, "package.json"),
      JSON.stringify(
        {
          name: "test-proxy-config-layout",
          type: "module",
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
        },
        null,
        2,
      ),
    );

    await Deno.writeTextFile(
      join(projectDir, "veryfront.config.ts"),
      `export default {
  layout: "components/layouts/DefaultLayout.tsx"
};`,
    );

    await Deno.mkdir(join(projectDir, "components/layouts"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "components/layouts/DefaultLayout.tsx"),
      `
export default function DefaultLayout({ children }: { children: React.ReactNode }) {
  return (
    <div id="proxy-config-layout">
      <nav id="proxy-config-nav">Proxy Config Nav</nav>
      <main>{children}</main>
      <footer id="proxy-config-footer">Proxy Config Footer</footer>
    </div>
  );
}
`,
    );

    await Deno.mkdir(join(projectDir, "pages"), { recursive: true });
    await Deno.writeTextFile(
      join(projectDir, "pages/index.tsx"),
      `
export default function Home() {
  return <div id="page-content">Proxy config layout page</div>;
}
`,
    );

    await withServer(
      projectDir,
      async (server) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/`);
        assertEquals(response.status, 502);
        assertEquals(await response.json(), {
          error: "Missing project context",
          detail: "x-project-slug header is required in proxy mode",
        });
      },
      "production",
      {
        PROXY_MODE: "1",
        PRODUCTION_MODE: "1",
        VERYFRONT_TRUST_FORWARDED_HEADERS: "1",
        VERYFRONT_API_BASE_URL: UNREACHABLE_LOCAL_PROXY_API_BASE_URL,
        VERYFRONT_API_INTERNAL_USER: "test-internal-user",
        VERYFRONT_API_INTERNAL_PASS: "test-internal-pass",
        VERYFRONT_API_TOKEN: "",
      },
    );
  });

  // Every `veryfront init` template, scaffolded by the compiled binary and
  // served side by side from one compiled `serve` process, as the hosted
  // runtime serves projects. A compiled binary always bundles a project's
  // modules and resolves their dependencies differently from a source run, so
  // a template can pass tests/integration/rendering/template-pages-worker-
  // isolation.test.ts and still fail here.
  //
  // The templates carry no node_modules: their npm imports load from esm.sh,
  // as React already does for every project in this suite.
  const TEMPLATE_ISOLATION_ENV = {
    WORKER_ISOLATION_ENABLED: "1",
    WORKER_ISOLATION_DATA: "1",
    WORKER_ISOLATION_API: "1",
  };

  type TemplateSetting = "isolation off" | "isolation on" | "isolation on, data function";
  type TemplateRequest = "page" | "api";

  /**
   * One GET per template that reaches an API route module without a model
   * provider. The agent routes export only POST, which needs one: a GET is
   * answered from the loaded module's exports, so it fails if the route does
   * not build or load.
   */
  const TEMPLATE_API_REQUESTS: Record<string, { path: string; status: number; body: string }> = {
    "ai-agent": { path: "/api/ag-ui", status: 405, body: "Allowed methods: POST" },
    "docs-agent": {
      path: "/api/uploads",
      status: 403,
      body: '{"error":"Forbidden"}',
    },
    "agentic-workflow": { path: "/api/workflows/runs", status: 200, body: '{"runs":[]}' },
    "multi-agent-system": { path: "/api/ag-ui", status: 405, body: "Allowed methods: POST" },
    "coding-agent": { path: "/api/ag-ui", status: 405, body: "Allowed methods: POST" },
    "saas-starter": { path: "/api/ag-ui", status: 405, body: "Allowed methods: POST" },
  };

  const TEMPLATE_DATA_MARKER = "vf-template-data-ran-in:";
  const TEMPLATE_DATA_REALM = `
  let realm = "worker";
  try {
    // A project worker may read only the project and framework sources.
    Deno.statSync("/");
    realm = "host";
  } catch {
    // The worker.
  }`;

  /**
   * A data function added to a template's index page, as a project would add
   * one, that imports and calls a package the template already uses: the
   * template's Markdown plugin where it has one, React otherwise.
   */
  const TEMPLATE_MARKDOWN_DATA_FUNCTION = `
import templateDataRemarkGfm from "remark-gfm@4.0.1";

export function getServerData() {${TEMPLATE_DATA_REALM}
  const data: Record<string, unknown> = {};
  templateDataRemarkGfm.call({ data: () => data });
  const extensions = Object.keys(data).length > 0 ? "" : "-without-extensions";
  return { props: { templateData: ${JSON.stringify(TEMPLATE_DATA_MARKER)} + realm + extensions } };
}
`;

  /**
   * React is inert in a project worker, which never renders, so the marker
   * reports the realm and not what the call returned.
   */
  const TEMPLATE_REACT_DATA_FUNCTION = `
import { isValidElement as templateDataIsValidElement } from "react";

export function getServerData() {${TEMPLATE_DATA_REALM}
  templateDataIsValidElement(null);
  return { props: { templateData: ${JSON.stringify(TEMPLATE_DATA_MARKER)} + realm } };
}
`;

  /**
   * Rows that fail today, keyed `<setting> | <template> | <request>`, with
   * text the server logs for the failure. A listed row must keep failing that
   * way, in the logs of its own request: when a fix lands the row passes, this
   * suite fails, and the entry is removed so the row is required from then on.
   */
  const TEMPLATE_KNOWN_FAILURES: Record<string, { reason: string; logged: string }> = {};

  /** A served root with every template under `projects/<template id>`. */
  async function createTemplateProjectsRoot(withDataFunction: boolean): Promise<string> {
    const root = await Deno.makeTempDir({ prefix: "vf-e2e-templates-" });
    const projects = join(root, "projects");
    await Deno.mkdir(projects);
    for (const { id } of TEMPLATES) {
      const result = await new Deno.Command(BINARY_PATH, {
        args: ["init", id, "--template", id, "--skip-install", "--skip-env-prompt", "--yes"],
        cwd: projects,
        env: { LOG_FORMAT: "text", VERYFRONT_NO_UPDATE_CHECK: "1" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        signal: AbortSignal.timeout(120_000),
      }).output();
      assertEquals(
        result.code,
        0,
        `init --template ${id} failed\n${new TextDecoder().decode(result.stdout)}\n${
          new TextDecoder().decode(result.stderr)
        }`,
      );
      if (!withDataFunction) continue;
      const pagePath = join(projects, id, "app", "page.tsx");
      const usesMarkdown = await exists(join(projects, id, "app", "markdown-renderer.tsx"));
      await Deno.writeTextFile(
        pagePath,
        await Deno.readTextFile(pagePath) +
          (usesMarkdown ? TEMPLATE_MARKDOWN_DATA_FUNCTION : TEMPLATE_REACT_DATA_FUNCTION),
      );
    }
    return root;
  }

  /**
   * Request every template's index page and API route from one server and
   * check each row, so one failing row does not hide the others.
   */
  async function assertTemplatesServed(
    setting: TemplateSetting,
    env: Record<string, string>,
    expectedDataRealm?: "worker",
  ): Promise<void> {
    const started = performance.now();
    const root = await createTemplateProjectsRoot(expectedDataRealm !== undefined);
    await withServer(
      root,
      async (server) => {
        const problems: string[] = [];
        const results: string[] = [];
        // Only the logs this request adds count for a known failure, so one
        // template's error cannot stand in for another's. Log chunks can
        // arrive after the response.
        const loggedSince = async (start: number, text: string): Promise<boolean> => {
          const deadline = Date.now() + 5_000;
          while (!server.logs.slice(start).join("").includes(text)) {
            if (Date.now() >= deadline) return false;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          return true;
        };
        const rowFailure = (
          response: { status: number; body: string },
          expected: { status: number; body?: string },
        ): string | undefined => {
          if (response.status !== expected.status) {
            return `status ${response.status}, expected ${expected.status}`;
          }
          if (expected.body !== undefined && !response.body.includes(expected.body)) {
            return `body does not contain ${JSON.stringify(expected.body)}`;
          }
          return undefined;
        };
        const check = async (
          template: string,
          request: TemplateRequest,
          path: string,
          expected: { status: number; body?: string },
        ) => {
          const row = `${setting} | ${template} | ${request}`;
          const known = TEMPLATE_KNOWN_FAILURES[row];
          const logStart = server.logs.length;
          const response = await requestProjectPage(server.port, template, path);
          const failure = rowFailure(response, expected);
          let result = "pass";
          if (failure) result = known ? "known failure" : "FAIL";
          results.push(`${row} | ${result}`);
          if (!known) {
            if (failure) problems.push(`${row}: ${failure}\n${response.body.slice(0, 2000)}`);
          } else if (!failure) {
            problems.push(
              `${row}: passes now. Remove it from TEMPLATE_KNOWN_FAILURES (${known.reason}).`,
            );
          } else if (!await loggedSince(logStart, known.logged)) {
            problems.push(
              `${row}: fails with ${failure}, not with the known ${JSON.stringify(known.logged)}`,
            );
          }
        };

        for (const { id } of TEMPLATES) {
          await check(id, "page", "/", {
            status: 200,
            body: expectedDataRealm && `${TEMPLATE_DATA_MARKER}${expectedDataRealm}"`,
          });
          const api = TEMPLATE_API_REQUESTS[id];
          if (api) await check(id, "api", api.path, api);
        }

        console.log(
          `[template-e2e] ${setting}: ${Math.round(performance.now() - started)}ms\n` +
            results.map((result) => `[template-e2e] ${result}`).join("\n"),
        );
        assertEquals(
          problems,
          [],
          `${problems.join("\n\n")}\n\nRecent logs:\n${server.logs.join("").slice(-16000)}`,
        );
      },
      "production",
      env,
    );
  }

  it("serves every init template's index page and API route with isolation off", async () => {
    await assertTemplatesServed("isolation off", {});
  });

  it("serves every init template's index page and API route from project workers", async () => {
    await assertTemplatesServed("isolation on", TEMPLATE_ISOLATION_ENV);
  });

  it("runs a data function added to every init template's index page in its project worker", async () => {
    await assertTemplatesServed("isolation on, data function", TEMPLATE_ISOLATION_ENV, "worker");
  });
});

it(
  "Compiled binary library imports in an API route, agent and tool",
  COMPILED_BINARY_E2E_OPTIONS,
  async () => {
    await ensureBinaryCompiled();
    try {
      // Cover the entire framework library, including the SSR-safe index.client.
      // Exercise aliases separately. Only the CLI runs a command on import.
      const { default: { exports } } = await import("../../deno.json", { with: { type: "json" } });
      const specifiers = Object.keys(exports).filter((key) => key !== "./cli")
        .map((key) => key.replace(/^\./, "veryfront"));
      assert(specifiers.includes("veryfront/run-events"));

      // Compare with source, including empty namespaces for type-only entries.
      const expected: Record<string, string[]> = {};
      for (const name of specifiers) {
        expected[name] = Object.keys(await import(name)).sort();
      }
      const probe = [
        ...specifiers.map((name, i) => `import * as m${i} from "${name}";`),
        "const loaded = {",
        ...specifiers.map((name, i) => `  "${name}": Object.keys(m${i}).sort(),`),
        "};",
      ].join("\n");
      const dir = await createTestProject("library-imports", "export default () => null;", {
        "agents/probe.ts": `${probe}
export default { id: "probe", config: { id: "probe", system: "Probe" }, generate: () => loaded };`,
        "tools/probe.ts": `${probe}
export default { id: "probe", description: "Probe", execute: () => loaded };`,
        "pages/api/lazy.ts": `export async function GET() {
  try {
    await import("veryfront/nope");
  } catch {
    return Response.json(Object.keys(await import("veryfront/api/ai-gateway")).sort());
  }
  throw new Error("Unexpectedly loaded an unknown export");
}`,
        "pages/api/probe.ts": `${probe}
import { getAgent } from "veryfront/agent";
import { getTool } from "veryfront/tool";
export function GET() {
  return Response.json({
    route: loaded,
    agent: getAgent("probe")?.generate(),
    tool: getTool("probe")?.execute(),
  });
}`,
      });
      await withServer(
        dir,
        async (server) => {
          const base = `http://127.0.0.1:${server.port}/api`;
          const response = await fetch(`${base}/probe`);
          const body = await response.text();
          assertEquals(response.status, 200, body + server.logs.join("").slice(-4000));
          const result = JSON.parse(body);
          const lazy = await fetch(`${base}/lazy`);
          const lazyBody = await lazy.text();
          assertEquals(lazy.status, 200, lazyBody + server.logs.join("").slice(-1100));
          assertEquals(JSON.parse(lazyBody), expected["veryfront/api/ai-gateway"]);
          for (const context of ["route", "agent", "tool"]) {
            assert(result[context], `Missing ${context}`);
            for (const name of specifiers) {
              assertEquals(result[context][name], expected[name], `${context} importing ${name}`);
            }
          }
        },
        "production",
        { DENO_TESTING: "0" },
      );
    } finally {
      await cleanupBinaryTestCache();
    }
  },
);

it(
  "loads the bundled MLflow exporter from a compiled CLI config",
  COMPILED_BINARY_E2E_OPTIONS,
  async () => {
    await ensureBinaryCompiled();
    const projectDir = await makeTempDir({ prefix: "compiled-mlflow-config-" });
    try {
      await Deno.writeTextFile(
        join(projectDir, "veryfront.config.ts"),
        `
import extEvalReportMlflow from "veryfront/extensions/ext-eval-report-mlflow";
import { defineConfig } from "veryfront";
export default defineConfig({
  extensions: [extEvalReportMlflow({ trackingUri: "https://mlflow.example.test" })],
});
`,
      );
      const result = await new Deno.Command(BINARY_PATH, {
        args: ["eval", "--list"],
        cwd: projectDir,
        env: { LOG_FORMAT: "text", VERYFRONT_NO_UPDATE_CHECK: "1", NO_COLOR: "1" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        signal: AbortSignal.timeout(120_000),
      }).output();
      const output = new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr);
      assertEquals(result.code, 0, output);
      assertStringIncludes(output, "No evals found.");
    } finally {
      await Deno.remove(projectDir, { recursive: true });
      await cleanupBinaryTestCache();
    }
  },
);
