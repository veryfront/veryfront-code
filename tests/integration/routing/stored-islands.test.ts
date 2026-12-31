import "#veryfront/schemas/_test-setup.ts";
import { MdxContentProcessor } from "@veryfront/ext-content-mdx";
import { TailwindCSSProcessor } from "@veryfront/ext-css-tailwind";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { computeHash } from "#veryfront/utils";
import { installBrowserReactModules } from "../../_helpers/browser-react.ts";
import {
  captureBrowserDiagnostics,
  closeChromium,
  findHydrationOrCspFailures,
  getBrowserDiagnosticMessages,
  launchChromium,
} from "../../_helpers/playwright.ts";
import { buildRelease } from "../modules/page-module-imports.test-helpers.ts";
import { type SiteRequest, withStoredSite } from "./stored-site.test-helpers.ts";

type Files = Record<string, string>;

const SERVER_ONLY = "server-only-table";
const ISLAND =
  '<veryfront-client-boundary data-client-ref="/_vf_modules/components/Counter.tsx.js?vf_source=exact#Counter"';

const FILES: Files = {
  "app/layout.tsx":
    `export default function Root({ children }) { return <html><body>{children}</body></html>; }`,
  "components/Counter.tsx": `"use client";
import { useState } from "react";
export function Counter({ start }: { start: number }) {
  const [count, setCount] = useState(start);
  return <button id="counter" onClick={() => setCount(count + 1)}>{count}</button>;
}`,
  "lib/data.ts": `const table = "${SERVER_ONLY}";\nexport const size = () => table.length;`,
};
const TSX_PAGE = `import { Counter } from "../../components/Counter.tsx";
import { size } from "../../lib/data.ts";
export default function Page() { return <main><p>Size {size()}</p><Counter start={3} /></main>; }`;

/** Server pages that alone import the client component. */
const PAGES: Record<string, Files> = {
  TSX: { ...FILES, "app/text/page.tsx": TSX_PAGE },
  MDX: {
    ...FILES,
    "app/text/page.mdx": `import { Counter } from "../../components/Counter.tsx";
import { size } from "../../lib/data.ts";

<p>Size {size()}</p>

<Counter start={3} />
`,
  },
};

const PROCESSORS = {
  ContentProcessor: new MdxContentProcessor(),
  CSSProcessor: new TailwindCSSProcessor(),
};

// Compiled modules stay on disk, so a new name keeps those of earlier runs out.
const uniqueName = () => `islands-${crypto.randomUUID().slice(0, 8)}`;

async function readPage(request: SiteRequest, address: string): Promise<string> {
  const response = await request(address);
  const html = await response.text();
  assertEquals(response.status, 200, html);
  return html;
}

// The project folder is not the folder that the test runs in, and pages render in
// this process. `stored-page-islands.test.ts` covers pages in the project's worker.
describe("client components that only a stored server page imports", () => {
  const previous = new Map<string, unknown>();
  let browser: Awaited<ReturnType<typeof launchChromium>> = null;
  beforeAll(async () => {
    for (const [name, processor] of Object.entries(PROCESSORS)) {
      previous.set(name, tryResolve(name));
      register(name, processor);
    }
    browser = await launchChromium();
    if (!browser) throw new Error("This integration test requires Chromium");
  });
  afterAll(async () => {
    await closeChromium(browser);
    for (const [name, processor] of previous) {
      if (processor === undefined) unregister(name);
      else register(name, processor);
    }
  });

  /** Open `/text`, use the component, and return every text the browser received. */
  async function useInBrowser(
    request: SiteRequest,
    assets: ReadonlyMap<string, string>,
  ): Promise<string[]> {
    const received: string[] = [];
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async ({ url, headers }) => {
        const { pathname, search } = new URL(url);
        const asset = assets.get(/^\/_vf\/assets\/([0-9a-f]{64})\.js$/.exec(pathname)?.[1] ?? "");
        const response = asset === undefined
          ? await request(pathname + search, "GET", Object.fromEntries(headers))
          : new Response(asset, { headers: { "content-type": "text/javascript" } });
        const type = response.headers.get("content-type") ?? "";
        // An event stream stays open, and carries no page code.
        if (/text|javascript|json/.test(type) && !type.includes("event-stream")) {
          received.push(await response.clone().text());
        }
        return response;
      },
    );
    const page = await browser!.newPage();
    try {
      const diagnostics = captureBrowserDiagnostics(page);
      const messages = () => getBrowserDiagnosticMessages(diagnostics);
      await installBrowserReactModules(page);
      await page.goto(`http://127.0.0.1:${server.addr.port}/text`, { waitUntil: "networkidle" });
      assertEquals(await page.textContent("#counter"), "3");
      await page.click("#counter");
      await page.waitForSelector("#counter:text-is('4')", { timeout: 15_000 }).catch((cause) => {
        throw new Error(`The component ignored the click: ${messages().join("\n")}`, { cause });
      });
      assertEquals(findHydrationOrCspFailures(messages()), []);
    } finally {
      await page.close();
      await server.shutdown();
    }
    return received;
  }

  for (const environment of ["preview", "production"] as const) {
    for (const [kind, files] of Object.entries(PAGES)) {
      it(`are interactive on a ${kind} page in a stored ${environment} site`, async () => {
        const release = environment === "production"
          ? await buildRelease({ config: { router: "app", experimental: { rsc: true } }, files })
          : undefined;
        const uploads = release?.uploads ?? [];
        const assets = new Map<string, string>();
        for (const text of uploads) assets.set(await computeHash(text), text);
        try {
          await withStoredSite(
            { name: uniqueName(), router: "app", environment, files, release, allHandlers: true },
            async (request) => {
              const received = await useInBrowser(request, assets);
              assertEquals(received.some((text) => text.includes("onClick")), true);
              assertEquals(received.filter((text) => text.includes(SERVER_ONLY)), []);
              assertEquals(uploads.filter((text) => text.includes(SERVER_ONLY)), []);
            },
          );
        } finally {
          await release?.dispose();
        }
      });
    }

    for (const [kind, files] of Object.entries(PAGES)) {
      // Under a client layout the document hydrates as a whole, without islands.
      // Both addresses use the same component file, compiled in two ways.
      it(`keep their ${kind} page apart from one under a client layout, in a stored ${environment} site`, () => {
        const [path, source] = Object.entries(files).find(([path]) => path.includes("/page."))!;
        return withStoredSite({
          name: uniqueName(),
          router: "app",
          environment,
          files: {
            ...files,
            "app/whole/layout.tsx":
              `"use client";\nexport default function Layout({ children }) { return <section>{children}</section>; }`,
            [path.replace("/text/", "/whole/")]: source,
          },
        }, async (request) => {
          for (const address of ["/whole", "/text", "/whole", "/text"]) {
            const html = await readPage(request, address);
            assertStringIncludes(html, '<button id="counter"');
            assertEquals(html.includes(ISLAND), address === "/text", address);
          }
        });
      });
    }
  }
});
