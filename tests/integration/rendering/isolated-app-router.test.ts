import "#veryfront/schemas/_test-setup.ts";
/**
 * App Router pages rendered in the project worker (`WORKER_ISOLATION_SSR`),
 * compared with the same page rendered on the host.
 *
 * @module tests/integration/rendering/isolated-app-router
 */

import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import {
  __resetPoolForTests,
  getWorkerPool,
  isSSRIsolationEnabled,
  WorkerPoolLimitError,
} from "#veryfront/security/sandbox/worker-pool.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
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

/** Reports the realm that evaluates it: the worker cannot read this variable. */
const REALM = `const realm = (() => {
  try {
    return Deno.env.get("WORKER_ISOLATION_SSR") === undefined ? "host" : "server";
  } catch {
    return "worker";
  }
})();
`;

async function setIsolation(on: boolean): Promise<void> {
  for (const flag of ISOLATION_FLAGS) {
    if (on) Deno.env.set(flag, "1");
    else Deno.env.delete(flag);
  }
  // The flags are read once per pool.
  await __resetPoolForTests();
  assertEquals(isSSRIsolationEnabled(), on);
}

async function inProject(
  files: Record<string, string>,
  run: (projectDir: string) => Promise<void>,
): Promise<void> {
  await withTestContext("isolated-app-router", async ({ projectDir }) => {
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(projectDir, path)), { recursive: true });
      await writeTextFile(join(projectDir, path), source);
    }
    await run(projectDir);
  });
}

async function render(
  projectDir: string,
  slug: string,
  isolated: boolean,
  prepare?: () => void,
): Promise<string> {
  await setIsolation(isolated);
  prepare?.();
  const url = new URL(`http://localhost/${slug}`);
  const renderer = await createRenderer({ projectDir, mode: "production" });
  const { html } = await runWithExactSourceIntegrationPolicy(
    { schemaVersion: 1, mode: "unrestricted" },
    () =>
      renderer.renderPage(slug, {
        url,
        request: new Request(url),
        skipCacheCheck: true,
        skipCachePersist: true,
      }),
  );
  return html;
}

function mainOf(html: string): string {
  const main = /<main[^>]*>.*<\/main>/s.exec(html)?.[0];
  if (main === undefined) throw new Error(`The page has no main element: ${html}`);
  return main;
}

async function thrownBy(...args: Parameters<typeof render>): Promise<unknown> {
  try {
    await render(...args);
  } catch (error) {
    return error;
  }
  throw new Error("The page rendered");
}

describe("App Router pages rendered in the project worker", () => {
  afterEach(() => setIsolation(false));

  it("renders a page in its nested layouts as the host does", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/posts/layout.tsx": `import { Section } from "../section.tsx";
export default function Posts({ children }) {
  return <Section.Provider value="posts"><nav>Posts</nav>{children}</Section.Provider>;
}
`,
      "app/section.tsx": `import { createContext } from "react";
export const Section = createContext("none");
`,
      "app/posts/[id]/page.tsx": `import { useContext, useId } from "react";
import { Section } from "../../section.tsx";
export default function Post({ params }) {
  return <p id={useId()}>{useContext(Section)} {params.id}</p>;
}
`,
    }, async (projectDir) => {
      const host = mainOf(await render(projectDir, "posts/7", false));
      assertEquals(mainOf(await render(projectDir, "posts/7", true)), host);
      assertStringIncludes(host, "posts<!-- --> <!-- -->7");
    });
  });

  for (const [extension, sibling] of [["ts", "tsx"], ["js", "jsx"], ["mjs", ""]]) {
    it(`emits exact ${extension} client boundaries in both rendering realms`, async () => {
      await inProject({
        "veryfront.config.js": `export default { experimental: { rsc: true } };`,
        "app/layout.tsx": ROOT_LAYOUT,
        [`components/counter.${extension}`]: `"use client";
import { useState, createElement } from "react";
export function Counter({ initial }) {
  const [count] = useState(initial);
  return createElement("button", null, count);
}
`,
        ...(sibling
          ? {
            [`components/counter.${sibling}`]:
              `export function Counter() { return "sibling-marker"; }`,
          }
          : {}),
        "app/sync/page.tsx": `import { Counter } from "../../components/counter.${extension}";
export default function Page() { return <Counter initial={3} />; }
`,
        "app/async/page.tsx": `import { Counter } from "../../components/counter.${extension}";
export default async function Page() { return <Counter initial={await Promise.resolve(3)} />; }
`,
      }, async (projectDir) => {
        for (const slug of ["sync", "async"]) {
          const host = mainOf(await render(projectDir, slug, false));
          const worker = mainOf(await render(projectDir, slug, true));
          assertStringIncludes(
            host,
            `data-client-ref="/_vf_modules/components/counter.${extension}.js?vf_source=exact#Counter"`,
          );
          assertStringIncludes(host, 'data-rsc-props="{&quot;initial&quot;:3}"');
          assertStringIncludes(host, "<button>3</button>");
          assertEquals(worker, host);
        }
      });
    });
  }

  it("evaluates the page, its layouts and its loading component only in the worker", async () => {
    await inProject({
      "app/layout.tsx": `${REALM}export default function RootLayout({ children }) {
  return <main title={realm}>{children}</main>;
}
`,
      "app/loading.tsx": `${REALM}globalThis.loadingRealm = realm;
export default function Loading() { return <p>Loading</p>; }
`,
      "app/page.tsx": `${REALM}export default function Page() {
  return <p>{realm} {globalThis.loadingRealm}</p>;
}
`,
    }, async (projectDir) => {
      const main = mainOf(await render(projectDir, "", true));
      assertStringIncludes(main, '<main title="worker">');
      assertStringIncludes(main, "worker<!-- --> <!-- -->worker");
      assertEquals((globalThis as { loadingRealm?: string }).loadingRealm, undefined);
    });
  });

  it("streams a page that suspends inside its loading boundary as the host does", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/loading.tsx": `export default function Loading() { return <p>Outer</p>; }`,
      "app/slow/loading.tsx": `export default function Loading() { return <p>Inner</p>; }`,
      "app/slow/page.tsx": `import { use } from "react";
let later;
export default function Page() {
  later ??= new Promise((resolve) => setTimeout(() => resolve("Ready"), 50));
  return <p>{use(later)}</p>;
}
`,
    }, async (projectDir) => {
      const host = await render(projectDir, "slow", false);
      const isolated = await render(projectDir, "slow", true);
      assertEquals(isolated, host);
      assertStringIncludes(mainOf(isolated), "Ready");
    });
  });

  it("fails a page that throws while loading as the host does", async () => {
    const layout =
      `export default function Layout({ children }) { return <main>{children}</main>; }`;
    await inProject({
      "app/layout.tsx": layout,
      "app/loading.tsx": `export default function Loading() { return <p>Outer</p>; }`,
      "app/slow/loading.tsx": `export default function Loading() { return <p>Inner</p>; }`,
      "app/slow/page.tsx": `import { use } from "react";
let later;
export default function Page() {
  later ??= new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 50));
  return <p>{use(later)}</p>;
}
`,
    }, async (projectDir) => {
      for (const isolated of [true, false]) {
        const error = await thrownBy(projectDir, "slow", isolated);
        assertStringIncludes(String(error), "late");
        assertEquals(resolveSSRFailure(error, { isLocalProject: false }).kind, "server-error");
      }
    });
  });

  it("answers a page that throws with the nearest error component as an uncached 500", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/error.tsx": `export default function RootError() { return <p>Outer</p>; }`,
      "app/broken/error.tsx": `export default function BrokenError({ error, reset }) {
  return <p>{error.name}: {error.message} {typeof reset}</p>;
}
`,
      "app/broken/page.tsx": `export default function Page() { throw new TypeError("no data"); }`,
    }, async (projectDir) => {
      const host = resolveSSRFailure(await thrownBy(projectDir, "broken", false), {
        isLocalProject: false,
      });
      const isolated = resolveSSRFailure(await thrownBy(projectDir, "broken", true), {
        isLocalProject: false,
      });
      if (host.kind !== "app-router-error-boundary" || isolated.kind !== host.kind) {
        throw new Error(`Unexpected answers: ${host.kind}, ${isolated.kind}`);
      }
      assertEquals(mainOf(isolated.html), mainOf(host.html));
      assertStringIncludes(mainOf(host.html), "TypeError<!-- -->: <!-- -->no data");
      assertEquals(isolated.html, host.html);
      assertEquals(host.error.name, "TypeError");
      assertEquals(host.error.message, "no data");
      assertEquals(isolated.error.name, "TypeError");
      assertEquals(isolated.error.message, "no data");
      assertStringIncludes(isolated.error.stack ?? "", "vf-api:");
      assertEquals(isolated.error.stack?.includes("isolated-worker-render.ts"), false);
    });
  });

  it("marks only the client error fallback after a server page throws", async () => {
    await inProject({
      "veryfront.config.js": `export default { experimental: { rsc: true } };`,
      "app/layout.tsx": ROOT_LAYOUT,
      "app/error.tsx": `"use client";
export default function Fallback() { return <button>Retry</button>; }`,
      "app/page.tsx": `export default function Page() { throw new Error("internal detail"); }`,
    }, async (projectDir) => {
      for (const isolated of [false, true]) {
        const outcome = resolveSSRFailure(await thrownBy(projectDir, "", isolated), {
          isLocalProject: false,
        });
        if (outcome.kind !== "app-router-error-boundary") throw new Error(outcome.kind);
        const html = mainOf(outcome.html);
        assertStringIncludes(
          html,
          'data-client-ref="/_vf_modules/app/error.tsx.js?vf_source=exact#default"',
        );
        assertStringIncludes(html, "<button>Retry</button>");
        assertEquals(html.includes("internal detail"), false);
      }
    });
  });

  it("keeps the page's error when its error component fails or is missing", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/plain/page.tsx": `export default function Page() { throw new Error("page failed"); }`,
      "app/failing/page.tsx": `export default function Page() { throw new Error("page failed"); }`,
      "app/failing/error.tsx": `export default function Fails() { throw new Error("again"); }`,
      "app/unsupported/page.tsx":
        `export default function Page() { throw new Error("page failed"); }`,
      "app/unsupported/error.tsx": `import "veryfront/server";
export default function Unsupported() { return null; }
`,
    }, async (projectDir) => {
      for (const slug of ["plain", "failing", "unsupported"]) {
        const error = await thrownBy(projectDir, slug, true);
        assertEquals((error as Error).message, "page failed", slug);
        assertEquals(resolveSSRFailure(error, { isLocalProject: false }).kind, "server-error");
      }
    });
  });

  it("answers as unavailable when the worker pool cannot take the error component", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/failing/page.tsx": `export default function Page() { throw new Error("page failed"); }`,
      "app/failing/error.tsx": `export default function Fails() { return <p>Error</p>; }`,
    }, async (projectDir) => {
      const full = new WorkerPoolLimitError("pool_queue_full", "the pool queue is full");
      const error = await thrownBy(projectDir, "failing", true, () => {
        const pool = getWorkerPool();
        const execute = pool.execute.bind(pool);
        let renders = 0;
        pool.execute = (...args) =>
          args[2].type === "render-ssr" && ++renders > 1 ? Promise.reject(full) : execute(...args);
      });
      assertEquals(error, full);
      assertEquals(resolveSSRFailure(error, { isLocalProject: false }).kind, "overloaded");
    });
  });

  it("answers a thrown notFound() or redirect() as the host does", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/error.tsx": `export default function RootError() { return <p>Error</p>; }`,
      "app/missing/page.tsx": `import { notFound } from "veryfront";
function Inner() { throw notFound({ headers: { "x-reason": "gone" } }); }
export default function Page() { return <div><Inner /></div>; }
`,
      "app/moved/page.tsx": `import { redirect } from "veryfront";
export default function Page() {
  throw redirect("/new?token=abc&next=%2F", true, { cookies: [{ name: "seen", value: "1" }] });
}
`,
      "app/wrapped/page.tsx": `import { notFound } from "veryfront";
export default function Page() { throw new Error("wrapped", { cause: notFound() }); }
`,
      "app/lookalike/page.tsx": `export default function Page() { throw { notFound: true }; }`,
    }, async (projectDir) => {
      const outcome = async (slug: string, isolated: boolean) =>
        resolveSSRFailure(await thrownBy(projectDir, slug, isolated), { isLocalProject: false });
      const missing = await outcome("missing", true);
      assertEquals(missing, {
        kind: "not-found",
        headers: { "x-reason": "gone" },
      });
      const moved = await outcome("moved", true);
      assertEquals(moved.kind === "redirect" && moved.location, "/new?token=abc&next=%2F");
      for (const slug of ["missing", "moved", "wrapped"]) {
        assertEquals(await outcome(slug, true), await outcome(slug, false), slug);
      }
      assertEquals((await outcome("lookalike", true)).kind, "app-router-error-boundary");
    });
  });

  it("answers a control result thrown inside a loading component as the host does", async () => {
    await inProject({
      "app/loading.tsx": `export default function Loading() { return <p>Loading</p>; }`,
      "app/moved/page.tsx": `import { redirect } from "veryfront";
export default function Page() { throw redirect("/new"); }
`,
    }, async (projectDir) => {
      const outcome = async (isolated: boolean) =>
        resolveSSRFailure(await thrownBy(projectDir, "moved", isolated), { isLocalProject: false });
      const moved = await outcome(true);
      assertEquals(moved.kind === "redirect" && moved.location, "/new");
      assertEquals(moved, await outcome(false));
    });
  });

  it("answers a control result with invalid headers or cookies as a server error", async () => {
    const page = (metadata: string) =>
      `import { notFound } from "veryfront";
export default function Page() { throw notFound(${metadata}); }
`;
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/instance/page.tsx": page(`{ headers: new Headers({ "x-reason": "gone" }) }`),
      "app/date/page.tsx": page(
        `{ cookies: [{ name: "seen", value: "1", expires: new Date(0) }] }`,
      ),
      "app/owned/page.tsx": page(`{ headers: { "set-cookie": "a=1" } }`),
      "app/undefined-header/page.tsx": page(`{ headers: { "x-reason": undefined } }`),
      "app/unknown-field/page.tsx": page(
        `{ cookies: [{ name: "seen", value: "1", age: undefined }] }`,
      ),
      "app/optional-field/page.tsx": page(
        `{ cookies: [{ name: "seen", value: "1", path: undefined }] }`,
      ),
    }, async (projectDir) => {
      const invalid = ["instance", "date", "owned", "undefined-header", "unknown-field"];
      for (const slug of invalid) {
        const failure = resolveSSRFailure(await thrownBy(projectDir, slug, true), {
          isLocalProject: false,
        });
        assertEquals(failure.kind, "server-error", slug);
      }
      const valid = resolveSSRFailure(await thrownBy(projectDir, "optional-field", true), {
        isLocalProject: false,
      });
      assertEquals(valid.kind, "not-found");
    });
  });

  it("does not show the error component for a page that fails to load", async () => {
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "app/error.tsx":
        `export default function Failed({ error }) { return <p>{error.message}</p>; }`,
      "app/empty/page.tsx": `export const title = "No component";`,
      "app/broken/page.tsx": `throw new Error("at load");
export default function Page() { return null; }
`,
    }, async (projectDir) => {
      for (const slug of ["empty", "broken"]) {
        for (const isolated of [false, true]) {
          const failure = resolveSSRFailure(await thrownBy(projectDir, slug, isolated), {
            isLocalProject: false,
          });
          assertEquals(failure.kind, "server-error", `${slug}, isolated: ${isolated}`);
        }
      }
    });
  });

  it("refuses a page that reads the environment through the framework", async () => {
    const pages = {
      named: `import { getEnv } from "veryfront";
export default function Page() { return <p>{getEnv("GREETING")}</p>; }
`,
      namespace: `import * as framework from "veryfront";
export default function Page() { return <p>{String(framework.getEnv?.("GREETING"))}</p>; }
`,
      whole: `import * as framework from "veryfront";
export default function Page() { return <p>{Object.keys(framework).length}</p>; }
`,
      shared: `import { read } from "../../lib/env.ts";
export default function Page() { return <p>{read("GREETING")}</p>; }
`,
      config: `import { defineConfigWithEnv } from "veryfront";
export default function Page() {
  return <p>{defineConfigWithEnv((title) => ({ title })).title}</p>;
}
`,
    };
    await inProject({
      "app/layout.tsx": ROOT_LAYOUT,
      "lib/env.ts": `export { getEnv as read, notFound } from "veryfront";`,
      "app/unused/page.tsx": `import * as framework from "veryfront";
import { notFound } from "../../lib/env.ts";
export default function Page() { return <p>{typeof framework.redirect} {typeof notFound}</p>; }
`,
      ...Object.fromEntries(
        Object.entries(pages).map(([slug, source]) => [`app/${slug}/page.tsx`, source]),
      ),
    }, async (projectDir) => {
      for (const slug of Object.keys(pages)) {
        const answer = resolveSSRFailure(await thrownBy(projectDir, slug, true), {
          isLocalProject: false,
        });
        assert(answer.kind === "overloaded", `${slug}: ${answer.kind}`);
        const name = slug === "config" ? "defineConfigWithEnv" : "getEnv";
        assertStringIncludes(answer.error.message, `the import "${name}" of "veryfront"`);
      }
      assertStringIncludes(
        await render(projectDir, "unused", true),
        "function<!-- --> <!-- -->function",
      );
    });
  });
});
