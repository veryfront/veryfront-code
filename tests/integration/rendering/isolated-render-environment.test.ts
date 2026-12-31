import "#veryfront/schemas/_test-setup.ts";
/**
 * The project environment of pages rendered in the project worker
 * (`WORKER_ISOLATION_SSR`), compared with the same page rendered on the host.
 *
 * @module tests/integration/rendering/isolated-render-environment
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  __resetPoolForTests,
  isSSRIsolationEnabled,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { markProjectEnvUnavailable } from "#veryfront/platform/compat/process/project-env-contract.ts";
import {
  getProjectEnvSnapshot,
  runWithTrustedProjectEnv,
} from "#veryfront/server/project-env/storage.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { PROJECT_RENDER_STAGES_ENV } from "#veryfront/rendering/project-render-stage.ts";
import { prepareComponentModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { waitFor } from "#veryfront/testing/deno-compat.ts";
import type { Logger } from "#veryfront/utils/logger/logger.ts";
import { runWithRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { ResponseBuilder } from "#veryfront/security/index.ts";
import {
  __clearPageDataEndpointCacheForTests,
  handlePageDataEndpoint,
} from "../../../src/server/handlers/request/module/page-data-endpoint-handler.ts";
import type { HandlerContext } from "../../../src/server/handlers/types.ts";
import {
  destroyRendererAdapter,
  type RendererInitializer,
  setRendererInitializer,
} from "../../../src/server/shared/renderer/index.ts";
import type { CachePayload, CacheStore } from "../../../src/rendering/cache/types.ts";
import type { RenderContext } from "../../../src/rendering/context/render-context.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { Renderer } from "../../../src/rendering/renderer.ts";
import { ContextAwareCacheCoordinator } from "../../../src/rendering/shared/context-aware-cache.ts";
import { resolveSSRFailure } from "../../../src/rendering/ssr-outcome.ts";
import { withTestContext } from "../../_helpers/context.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;

const ROOT_LAYOUT = `export default function RootLayout({ children }) {
  return <html lang="en"><body><main>{children}</main></body></html>;
}
`;

const PAGES: Record<string, string> = {
  named: `import { getEnv } from "veryfront";
export default function Page() { return <p>{getEnv("GREETING")} {String(getEnv("MISSING"))}</p>; }
`,
  namespace: `import * as framework from "veryfront";
export default function Page() { return <p>{framework.getEnv("GREETING")}</p>; }
`,
  config: `import { defineConfigWithEnv } from "veryfront";
export default function Page() {
  return <p>{defineConfigWithEnv((title) => ({ title })).title}</p>;
}
`,
  process: `export default function Page() {
  return <p>{process.env.GREETING} {String(process.env.MISSING)} {String(process.env.HOME)}</p>;
}
`,
  deno: `export default function Page() { return <p>{Deno.env.get("GREETING")}</p>; }
`,
  listed: `export default function Page() {
  return <p>{Object.keys(process.env).sort().join() + String("HOME" in process.env)} hello</p>;
}
`,
  key: `import { getEnv } from "veryfront";
export default function Page() { return <p>hello {String(getEnv(undefined))}</p>; }
`,
  module: `import { greeting } from "../../lib/greeting.ts";
const again = process.env.GREETING;
export default function Page() { return <p>{greeting} {again}</p>; }
`,
  client: `"use client";
const greeting = process.env.GREETING;
export default function Page() { return <p>{greeting}</p>; }
`,
  suspended: `import { Suspense, use } from "react";
import { getEnv } from "veryfront";
let later;
function Late() { use(later ??= new Promise((resolve) => setTimeout(resolve, 20))); return <p>{getEnv("GREETING")}</p>; }
export default function Page() { return <Suspense fallback="wait"><Late /></Suspense>; }
`,
};

/** The host runs no data function for a project with an environment of its own. */
const DATA_PAGE = `export function getServerData() {
  return {
    props: {
      greeting: process.env.GREETING,
      token: String(process.env.VERYFRONT_API_TOKEN),
    },
  };
}
export default function Page({ greeting, token }) { return <p>{greeting + ":" + token}</p>; }
`;

/** Collects what project code prints, not what the server logs. */
function collectPrinted(lines: string[], isPrinted = false): Logger {
  const write = (level: string) => (message: string) => {
    if (isPrinted) lines.push(`${level}: ${message}`);
  };
  return {
    debug: write("debug"),
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
    time: (_label, fn) => fn(),
    child: (fields) => collectPrinted(lines, isPrinted || fields?.event_kind === "route_console"),
    component: () => collectPrinted(lines, isPrinted),
  };
}

/** A renderer whose page data shows the environment and how often it was made. */
function createDataRenderer(): RendererInitializer {
  let count = 0;
  const renderer = {
    resolvePageData: (slug: string) =>
      Promise.resolve({
        slug,
        props: { value: Deno.env.get("GREETING"), count: ++count },
        frontmatter: {},
        ignoresLeftOutParams: true,
      }),
  } as unknown as Renderer;
  return {
    initialize: () => Promise.resolve(renderer),
    isInitialized: () => true,
    get: () => renderer,
    destroy: () => Promise.resolve(),
  };
}

async function setIsolation(on: boolean): Promise<void> {
  for (const flag of ISOLATION_FLAGS) {
    if (on) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  // The flags are read once per pool.
  await __resetPoolForTests();
  assertEquals(isSSRIsolationEnabled(), on);
}

async function inProject(run: (projectDir: string) => Promise<void>): Promise<void> {
  await withTestContext("isolated-render-environment", async ({ projectDir }) => {
    const files = {
      "app/layout.tsx": ROOT_LAYOUT,
      "lib/greeting.ts": `export const greeting = process.env.GREETING;`,
      ...Object.fromEntries(
        Object.entries({ ...PAGES, data: DATA_PAGE }).map((
          [slug, source],
        ) => [`app/${slug}/page.tsx`, source]),
      ),
    };
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(projectDir, path)), { recursive: true });
      await writeTextFile(join(projectDir, path), source);
    }
    await run(projectDir);
  });
}

/** The page's markup, suspended parts included, rendered with `env` as the project's environment. */
async function render(
  projectDir: string,
  slug: string,
  env: Record<string, string> | undefined,
  shared?: Awaited<ReturnType<typeof createRenderer>>,
): Promise<string> {
  const url = new URL(`http://localhost/${slug}`);
  const renderPage = async () => {
    const renderer = shared ?? await createRenderer({ projectDir, mode: "production" });
    const { html } = await renderer.renderPage(slug, {
      url,
      request: new Request(url),
      skipCacheCheck: shared === undefined,
      skipCachePersist: shared === undefined,
    });
    const markup = /<main[^>]*>.*<\/body>/s.exec(html)?.[0];
    if (markup === undefined) throw new Error(`The page has no main element: ${html}`);
    return markup;
  };
  return await runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () => env === undefined ? renderPage() : runWithTrustedProjectEnv(env, {}, renderPage),
  );
}

describe("the project environment of pages rendered in the project worker", () => {
  afterEach(() => setIsolation(false));

  it("gives a page the environment the host gives it", async () => {
    await inProject(async (projectDir) => {
      const env = { GREETING: "hello", NODE_ENV: "preview" };
      for (const slug of Object.keys(PAGES)) {
        await setIsolation(true);
        const isolated = await render(projectDir, slug, env);
        await setIsolation(false);
        const hosted = await render(projectDir, slug, env);
        if (slug === "suspended") {
          // Whether React sends the fallback first depends on timing.
          for (const markup of [isolated, hosted]) assertStringIncludes(markup, "<p>hello</p>");
          continue;
        }
        assertEquals(isolated, hosted, slug);
        assertStringIncludes(isolated, slug === "config" ? "preview" : "hello");
      }
    });
  });

  it("gives each render its own environment, without the server's credential", async () => {
    await inProject(async (projectDir) => {
      await writeTextFile(
        join(projectDir, "app/named/page.tsx"),
        `import { getEnv } from "veryfront";
export default function Page() {
  return <p>{getEnv("GREETING") + ":" + getEnv("VERYFRONT_API_TOKEN")}</p>;
}
`,
      );
      await setIsolation(true);
      const greetings = ["one", "two", "three"];
      const pages = await Promise.all(
        greetings.map((GREETING) =>
          render(projectDir, "named", { GREETING, VERYFRONT_API_TOKEN: "not-for-pages" })
        ),
      );
      for (const [index, greeting] of greetings.entries()) {
        assertStringIncludes(pages[index]!, `${greeting}:undefined`);
      }
    });
  });

  it("gives data functions the environment, without the server's credential", async () => {
    await inProject(async (projectDir) => {
      await setIsolation(true);
      const env = { GREETING: "hello", VERYFRONT_API_TOKEN: "not-for-pages" };
      assertStringIncludes(await render(projectDir, "data", env), "<p>hello:undefined</p>");
    });
  });

  it("puts what a render prints in its project's log", async () => {
    await inProject(async (projectDir) => {
      await writeTextFile(
        join(projectDir, "app/named/page.tsx"),
        `const secret = { password: process.env.SECRET };
console.log("top", secret);
export default function Page() {
  console.error("render", secret);
  setTimeout(() => console.log("late", process.env.GREETING), 50);
  return <p>{process.env.GREETING}</p>;
}
`,
      );
      await setIsolation(true);
      const names = ["one", "two"];
      const logs = names.map((): string[] => []);
      await Promise.all(names.map((GREETING, index) =>
        runWithRequestContext(
          { requestId: GREETING, projectId: GREETING, logger: collectPrinted(logs[index]!) },
          () => render(projectDir, "named", { GREETING, SECRET: `secret ${GREETING}` }),
        )
      ));
      await waitFor(() =>
        names.every((name, index) => logs[index]!.includes(`info: late ${name}`))
      );
      for (const [index, name] of names.entries()) {
        assertEquals(logs[index]!.sort(), [
          'error: render {"password":[REDACTED]}',
          `info: late ${name}`,
          // The page loads once for its data and once to render.
          'info: top {"password":[REDACTED]}',
          'info: top {"password":[REDACTED]}',
        ]);
      }
    });
  });

  it("puts what a suspended page prints in the log of its own request", async () => {
    await inProject(async (projectDir) => {
      await writeTextFile(
        join(projectDir, "app/named/page.tsx"),
        `import { Suspense, use } from "react";
const waits = new Map();
function wait(id) {
  if (!waits.has(id)) waits.set(id, new Promise((resolve) => setTimeout(resolve, 20)));
  return waits.get(id);
}
function Late({ id }) { use(wait(id)); console.log("late", id); return <p>{id}</p>; }
export default function Page() {
  const id = (globalThis.pageCount = (globalThis.pageCount ?? 0) + 1);
  console.log("early", id);
  return <Suspense fallback="wait"><Late id={id} /></Suspense>;
}
`,
      );
      await setIsolation(true);
      // One worker renders all of them, the first one without a request log.
      await render(projectDir, "named", { GREETING: "hello" });
      const logs: string[][] = [[], [], []];
      const renderInto = (lines: string[]) =>
        runWithRequestContext(
          { requestId: crypto.randomUUID(), projectId: "suspended", logger: collectPrinted(lines) },
          () => render(projectDir, "named", { GREETING: "hello" }),
        );
      await renderInto(logs[0]!);
      await Promise.all(logs.slice(1).map(renderInto));
      for (const lines of logs) {
        const id = /early (\d+)/.exec(lines[0] ?? "")?.[1];
        assertEquals(lines, [`info: early ${id}`, `info: late ${id}`]);
      }
    });
  });

  it("keeps cached pages of different environments apart", async () => {
    await inProject(async (projectDir) => {
      await setIsolation(true);
      const renderer = await createRenderer({ projectDir, mode: "production" });
      const read = async (env: Record<string, string> | undefined, slug = "deno") =>
        /<p[^>]*>(.*?)<\/p>/s.exec(await render(projectDir, slug, env, renderer))?.[1];
      const one = { GREETING: "one" };
      const two = { GREETING: "two" };
      assertEquals(await read(one), "one");
      assertEquals(await read(two), "two");
      assertEquals(await read(one), "one");
      assertEquals(await Promise.all([one, two, one].map((env) => read(env, "suspended"))), [
        "one",
        "two",
        "one",
      ]);
      await assertRejects(() => read(undefined));
      const refusal = await assertRejects(() =>
        runWithTrustedProjectEnv({}, {}, () => {
          markProjectEnvUnavailable(getProjectEnvSnapshot()!);
          return render(projectDir, "deno", undefined, renderer);
        })
      );
      assertStringIncludes(String(refusal), "project environment is unavailable");
    });
  });

  it("keeps stored page data of different environments apart", async () => {
    await setIsolation(true);
    await readStoredPageData();
  });

  it("does so for a project whose releases render only in its worker", async () => {
    await setIsolation(false);
    Deno.env.set("WORKER_ISOLATION_ENABLED", "1");
    Deno.env.set("WORKER_ISOLATION_PROCESS", "1");
    Deno.env.set("WORKER_ISOLATION_PROCESS_LAUNCHER", "/usr/bin/env");
    Deno.env.set(PROJECT_RENDER_STAGES_ENV, "stored-data:enforced");
    await __resetPoolForTests();
    try {
      await readStoredPageData();
    } finally {
      Deno.env.delete(PROJECT_RENDER_STAGES_ENV);
      Deno.env.delete("WORKER_ISOLATION_PROCESS");
      Deno.env.delete("WORKER_ISOLATION_PROCESS_LAUNCHER");
    }
  });

  async function readStoredPageData(): Promise<void> {
    setRendererInitializer(createDataRenderer());
    const ctx = {
      projectDir: "/project",
      projectSlug: "stored-data",
      projectId: "stored-data",
      releaseId: "release-1",
      resolvedEnvironment: "production",
      config: {},
      adapter: denoAdapter,
      securityConfig: null,
    } as unknown as HandlerContext;
    const request = new Request("http://localhost/_veryfront/page-data/about.json");
    const read = (env: Record<string, string>, known = true) =>
      runWithTrustedProjectEnv(env, {}, async () => {
        if (!known) markProjectEnvUnavailable(getProjectEnvSnapshot()!);
        const { response } = await handlePageDataEndpoint(
          request,
          new URL(request.url).pathname,
          ctx,
          () => new ResponseBuilder(),
          (response) => ({ response, continue: false }),
          String,
        );
        const body = await response!.json();
        return body.props ?? response!.status;
      });
    try {
      assertEquals(await read({ GREETING: "one" }), { value: "one", count: 1 });
      assertEquals(await read({ GREETING: "two" }), { value: "two", count: 2 });
      assertEquals(await read({ GREETING: "one" }), { value: "one", count: 1 });
      assertEquals(await read({ GREETING: "one" }, false), 503);
    } finally {
      __clearPageDataEndpointCacheForTests();
      await destroyRendererAdapter();
      setRendererInitializer();
    }
  }

  it("clears the pages that another renderer stored for any environment", async () => {
    await setIsolation(true);
    const data = new Map<string, CachePayload>();
    // Can't delete by prefix, so it takes the way for plain key-value stores.
    const store: CacheStore = {
      get: (key) => Promise.resolve(data.get(key)),
      set: (key, value) => Promise.resolve(void data.set(key, value)),
      delete: (key) => Promise.resolve(void data.delete(key)),
      clear: () => Promise.resolve(data.clear()),
      destroy: () => Promise.resolve(),
    };
    const ctx = { projectId: "cleared", cachePrefix: "cleared:production:one" } as RenderContext;
    const stored = ["a", "b"].map((name) => ({
      ...ctx,
      cachePrefix: `${ctx.cachePrefix}:env-${name}`,
    }));
    const writer = new ContextAwareCacheCoordinator({ store });
    const hits = () =>
      Promise.all(
        stored.map(async (own) => (await writer.checkCache("page", own, undefined, "alias")).hit),
      );
    for (const slug of [undefined, "page"]) {
      for (const own of stored) {
        const result = { html: "page", frontmatter: {}, stream: null };
        await writer.persistResult(result, "page", own, undefined, "alias");
      }
      assertEquals(await hits(), [true, true]);
      await new Renderer({ cache: { store } }).clearCache(ctx, slug);
      assertEquals(await hits(), [false, false]);
    }
  });

  it("tells an empty environment from none", async () => {
    await inProject(async (projectDir) => {
      await setIsolation(true);
      await assertRejects(() => render(projectDir, "client", undefined));
      assertStringIncludes(await render(projectDir, "client", {}), "<p></p>");
    });
  });

  it("checks for an environment when it reuses a build", async () => {
    await inProject(async (projectDir) => {
      const { fs } = denoAdapter;
      const snapshotFs = Object.assign(Object.create(fs), {
        getSourceSnapshotIdentity: () => Promise.resolve("environment-test"),
        getSourceSnapshotFingerprint: () => Promise.resolve("one"),
      });
      const adapter = Object.assign(Object.create(denoAdapter), { fs: snapshotFs });
      const prepare = (slug: string) =>
        prepareComponentModule({
          projectDir,
          modulePath: join(projectDir, `app/${slug}/page.tsx`),
          adapter,
        });
      const withEnvironment = (slug: string) =>
        runWithTrustedProjectEnv({}, {}, () => prepare(slug));
      const refusal = "without a project environment";

      const built = await withEnvironment("named");
      await assertRejects(() => prepare("named"), Error, refusal);
      assertEquals((await withEnvironment("named")).sha256, built.sha256);

      await assertRejects(() => prepare("namespace"), Error, refusal);
      await withEnvironment("namespace");
    });
  });

  it("reuses a page's build only for the same environment, source and release", async () => {
    await inProject(async (projectDir) => {
      await setIsolation(true);
      const source = { identity: "release:1", fingerprint: "one" };
      const adapter = Object.assign(Object.create(denoAdapter), {
        fs: Object.assign(Object.create(denoAdapter.fs), {
          getSourceSnapshotIdentity: () => Promise.resolve(source.identity),
          getSourceSnapshotFingerprint: () => Promise.resolve(source.fingerprint),
        }),
      });
      const shows = async (greeting: string, text: string) => {
        const renderer = await createRenderer({ projectDir, mode: "production", adapter });
        const html = await render(projectDir, "module", { GREETING: greeting }, renderer);
        assertStringIncludes(html.replaceAll("<!-- -->", ""), `<p>${text} ${greeting}</p>`);
      };
      const edit = (prefix: string) =>
        writeTextFile(
          join(projectDir, "lib/greeting.ts"),
          `export const greeting = ${JSON.stringify(prefix)} + process.env.GREETING;`,
        );

      await shows("hello", "hello");
      // An edit the snapshot does not name yet shows which builds are reused.
      await edit("second ");
      await shows("hello", "hello");
      await shows("moin", "second moin");
      await shows("hello", "hello");
      source.fingerprint = "two";
      await shows("hello", "second hello");
      await edit("third ");
      source.identity = "release:2";
      await shows("hello", "third hello");
      await shows("moin", "third moin");
    });
  });

  it("refuses a page that reads the environment when there is none to give", async () => {
    await inProject(async (projectDir) => {
      await setIsolation(true);
      for (const slug of ["named", "namespace", "config"]) {
        const error = await assertRejects(() => render(projectDir, slug, undefined));
        const failure = resolveSSRFailure(error, { isLocalProject: false });
        assert(failure.kind === "overloaded", `${slug}: ${failure.kind}`);
        assertStringIncludes(failure.error.message, "without a project environment");
      }
    });
  });
});
