import "../../_helpers/context.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { PAGE_FILE_LISTS_ENV } from "#veryfront/release-assets/page-file-lists-setting.ts";
import { computeHash } from "#veryfront/utils";
import { installBrowserReactModules } from "../../_helpers/browser-react.ts";
import {
  captureBrowserDiagnostics,
  closeChromium,
  findHydrationOrCspFailures,
  getBrowserDiagnosticMessages,
  launchChromium,
} from "../../_helpers/playwright.ts";
import {
  buildRelease,
  registerBuildExtensions,
} from "../modules/page-module-imports.test-helpers.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

type Mode = "pages" | "app" | "app without RSC";

/** Counts clicks, and says when it listens to them. */
const counter = (name: string) =>
  `"use client";
import { useEffect, useState } from "react";
import { addVisit } from "../lib/visits.ts";
addVisit("${name}");
export default function ${name}() {
  const [count, setCount] = useState(3);
  const [isReady, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return <button id="${name}" data-ready={isReady} onClick={() => setCount(count + 1)}>{count}</button>;
}`;
const page = (name: string, other: string, up: string) =>
  `import ${name} from "${up}components/${name}.tsx";
export default function Page() {
  return <main><${name} /><a id="go" href="${other}">Next</a><script type="module" src="/_vf_modules/lib/widgets/chart.js" /></main>;
}`;

const COMMON: Record<string, string> = {
  "middleware.ts": "export default async (_c, next) => await next();",
  "components/First.tsx": counter("First"),
  "components/Second.tsx": counter("Second"),
  // Every file that imports this has to get the same copy.
  "lib/visits.ts":
    `const visits: string[] = [];\nexport function addVisit(name: string) { visits.push(name); globalThis.visits = visits; }`,
  // Loaded by its address.
  "lib/widgets/chart.tsx":
    `import { addVisit } from "../visits.ts";\naddVisit("chart");\nglobalThis.chartUrl = import.meta.url;\nexport default function Chart() { return null; }`,
};

const FILES: Record<"pages" | "app", Record<string, string>> = {
  pages: {
    ...COMMON,
    "pages/layout.tsx": `export default ({ children }) => <section>{children}</section>;`,
    "pages/index.tsx": page("First", "/second", "../"),
    "pages/second.tsx": page("Second", "/", "../"),
  },
  app: {
    ...COMMON,
    "app/layout.tsx":
      `export default function Layout({ children }) { return <html><body>{children}</body></html>; }`,
    "app/page.tsx": page("First", "/second", "../"),
    "app/second/page.tsx": page("Second", "/", "../../"),
  },
};

describe("published pages that list only their own files, in a browser", () => {
  let browser: Awaited<ReturnType<typeof launchChromium>> = null;
  beforeAll(async () => {
    await registerBuildExtensions();
    browser = await launchChromium();
    if (!browser) throw new Error("This integration test requires Chromium");
  });
  afterAll(() => closeChromium(browser));

  async function visit(mode: Mode, query: string): Promise<void> {
    const router = mode === "pages" ? "pages" : "app";
    const rsc = mode !== "app without RSC";
    // Without RSC, only client pages of the App Router start in the browser.
    const files = Object.fromEntries(
      Object.entries(FILES[router]).map(([path, code]) => [
        path,
        mode === "app without RSC" && path.endsWith("page.tsx") ? `"use client";\n${code}` : code,
      ]),
    );
    const release = await buildRelease({ config: { router, experimental: { rsc } }, files });
    const assets = new Map<string, string>();
    for (const text of release.uploads) assets.set(await computeHash(text), text);
    const failed: string[] = [];
    const name = `own-files-${crypto.randomUUID()}`;
    try {
      await withStoredSite(
        { name, router, rsc, environment: "production", files, release, allHandlers: true },
        async (request) => {
          // Tests keep their settings per async context, which a server does not inherit.
          const inTest = AsyncLocalStorage.snapshot();
          const server = Deno.serve(
            { hostname: "127.0.0.1", port: 0, onListen() {} },
            async ({ url, headers }) => {
              const { pathname, search } = new URL(url);
              const hash = /^\/_vf\/assets\/([0-9a-f]{64})\.js$/.exec(pathname)?.[1];
              const asset = hash && assets.get(hash);
              const response = asset
                ? new Response(asset, { headers: { "content-type": "text/javascript" } })
                : await inTest(() =>
                  request(pathname + search, "GET", Object.fromEntries(headers))
                );
              if (response.status >= 400 && /_vf_modules|\.js$|rsc|pages/.test(pathname)) {
                failed.push(pathname);
              }
              return response;
            },
          );
          const tab = await browser!.newPage();
          try {
            const diagnostics = captureBrowserDiagnostics(tab);
            await installBrowserReactModules(tab);
            const use = async (id: string, clicks = 1) => {
              await tab.waitForSelector(`#${id}[data-ready=true]:text-is('3')`);
              for (let click = 1; click <= clicks; click++) {
                await tab.click(`#${id}`);
                await tab.waitForSelector(`#${id}:text-is('${3 + click}')`);
              }
            };
            const origin = `http://127.0.0.1:${server.addr.port}`;
            await tab.goto(`${origin}/${query}`, { waitUntil: "networkidle" });
            await use("First", 2);
            assertEquals(
              await tab.evaluate(() => {
                const page = globalThis as unknown as { visits: string[]; chartUrl: string };
                return [page.visits.toSorted().join(), new URL(page.chartUrl).pathname];
              }),
              ["First,chart", "/_vf_modules/lib/widgets/chart.js"],
            );
            await tab.click("#go");
            await use("Second");
            await tab.goBack();
            await use("First");
            assertEquals(findHydrationOrCspFailures(getBrowserDiagnosticMessages(diagnostics)), []);
            assertEquals(failed, []);
          } finally {
            await tab.close();
            await server.shutdown();
          }
        },
      );
    } finally {
      await release.dispose();
    }
  }

  for (const mode of ["pages", "app", "app without RSC"] as const) {
    for (const [view, query] of [["the site", ""], ["Studio's view", "?studio_embed=true"]]) {
      it(`open, change and go back in ${view} (${mode})`, async () => {
        Deno.env.set(PAGE_FILE_LISTS_ENV, "*");
        try {
          await visit(mode, query!);
        } finally {
          Deno.env.delete(PAGE_FILE_LISTS_ENV);
        }
      });
    }
  }
});
