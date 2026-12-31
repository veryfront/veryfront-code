import "#veryfront/schemas/_test-setup.ts";
import { MdxContentProcessor } from "@veryfront/ext-content-mdx";
import { TailwindCSSProcessor } from "@veryfront/ext-css-tailwind";
import { dirname } from "#veryfront/compat/path";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import type { ContentCompileOptions } from "#veryfront/extensions/content/index.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { mkdir, writeTextFile } from "#veryfront/platform/compat/fs.ts";
import { SSRHandler } from "#veryfront/server/handlers/request/ssr/ssr.handler.ts";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { computeHash } from "#veryfront/utils";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import type { HandlerContext } from "#veryfront/types";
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

type Router = "app" | "pages";
type Files = Record<string, string>;

const ROOT = `export default function Root({ children }) {
  return <html><body><main>{children}</main></body></html>;
}
`;

/** An override for `h1` and a supplied `Card`. `data-live` tells whether the browser runs them. */
const COMPONENTS = `"use client";
import { useEffect, useState } from "react";
function Live({ as: Tag, ...props }) {
  const [live, setLive] = useState("no");
  useEffect(() => setLive("yes"), []);
  return <Tag data-live={live} {...props} />;
}
export function Heading(props) { return <Live as="h1" data-own="yes" {...props} />; }
export function Card(props) { return <Live as="aside" {...props} />; }
`;

const providerFrom = (specifier: string) =>
  `import { MDXProvider } from "veryfront/mdx";
import { Card, Heading } from "${specifier}";
const components = { h1: Heading, Card };
export default function Provider({ children }) {
  return <MDXProvider components={components}>{children}</MDXProvider>;
}
`;

const PAGE = "# Heading\n\n<Card>Inside</Card>\n";
const NOTE_PAGE = `import Note from "NOTE";\n\n<Note />\n`;

interface Site {
  router: Router;
  files: Files;
  /** Whether the browser keeps the server's markup without running the components. */
  staticInBrowser?: boolean;
}

/** Projects whose layout or App component puts an `MDXProvider` around `/text`. */
const SITES: Record<string, Site> = {
  "a Pages Router layout": {
    router: "pages",
    files: { "pages/text.mdx": PAGE, "pages/layout.tsx": providerFrom("../ui/own.tsx") },
  },
  "a Pages Router App component": {
    router: "pages",
    files: { "pages/text.mdx": PAGE, "components/app.tsx": providerFrom("../ui/own.tsx") },
  },
  "a Pages Router layout, for an imported MDX file": {
    router: "pages",
    files: {
      "pages/text.mdx": NOTE_PAGE.replace("NOTE", "../content/note.mdx"),
      "content/note.mdx": PAGE,
      "pages/layout.tsx": providerFrom("../ui/own.tsx"),
    },
  },
  "an App Router layout": {
    router: "app",
    files: {
      "app/text/page.mdx": PAGE,
      "app/text/layout.tsx": providerFrom("../../ui/own.tsx"),
      "app/layout.tsx": ROOT,
    },
  },
  "an App Router client layout": {
    router: "app",
    files: {
      "app/text/page.mdx": PAGE,
      "app/text/layout.tsx": `"use client";\n${providerFrom("../../ui/own.tsx")}`,
      "app/layout.tsx": ROOT,
    },
    staticInBrowser: true,
  },
  "an App Router layout, for an imported MDX file": {
    router: "app",
    files: {
      "app/text/page.mdx": NOTE_PAGE.replace("NOTE", "../../content/note.mdx"),
      "content/note.mdx": PAGE,
      "app/text/layout.tsx": providerFrom("../../ui/own.tsx"),
      "app/layout.tsx": ROOT,
    },
    staticInBrowser: true,
  },
};
for (const { files } of Object.values(SITES)) files["ui/own.tsx"] = COMPONENTS;

const uniqueName = () => `mdx-provider-${crypto.randomUUID().slice(0, 8)}`;

async function assertProvided(response: Response | null | undefined): Promise<void> {
  assertExists(response);
  const html = await response.text();
  assertEquals(response.status, 200, html);
  assertStringIncludes(html, '<h1 data-live="no" data-own="yes" id="heading">Heading</h1>');
  assertStringIncludes(html, '<aside data-live="no">Inside</aside>');
}

/** Open `/text` in a browser, and check the provided components once its scripts have run. */
async function assertProvidedInBrowser(
  browser: NonNullable<Awaited<ReturnType<typeof launchChromium>>>,
  request: SiteRequest,
  assets: ReadonlyMap<string, string>,
  live: boolean,
): Promise<void> {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    ({ url, headers }) => {
      const { pathname, search } = new URL(url);
      const asset = assets.get(/^\/_vf\/assets\/([0-9a-f]{64})\.js$/.exec(pathname)?.[1] ?? "");
      return asset === undefined
        ? request(pathname + search, "GET", Object.fromEntries(headers))
        : new Response(asset, { headers: { "content-type": "text/javascript" } });
    },
  );
  const page = await browser.newPage();
  try {
    const diagnostics = captureBrowserDiagnostics(page);
    const messages = () => getBrowserDiagnosticMessages(diagnostics);
    await installBrowserReactModules(page);
    await page.goto(`http://127.0.0.1:${server.addr.port}/text`, { waitUntil: "networkidle" });
    const state = `[data-live="${live ? "yes" : "no"}"]`;
    await page.waitForSelector(`h1[data-own="yes"]${state}`, { timeout: 15_000 })
      .catch((cause) => {
        throw new Error(`The override is missing: ${messages().join("\n")}`, { cause });
      });
    assertEquals(await page.textContent("h1"), "Heading");
    assertEquals(await page.textContent(`aside${state}`), "Inside");
    // A page that the browser leaves as it is has no hydration data, and may say so.
    if (live) assertEquals(findHydrationOrCspFailures(messages()), []);
  } finally {
    await page.close();
    await server.shutdown();
  }
}

/** Serve a project that lies in a folder, as local development does. */
async function requestLocalPage(
  router: Router,
  rsc: boolean,
  files: Files,
  check: (response: Response | undefined) => Promise<void>,
): Promise<void> {
  await withTempDir(async (projectDir) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(`${projectDir}/${path}`), { recursive: true });
      await writeTextFile(`${projectDir}/${path}`, content);
    }
    const context: HandlerContext = {
      projectDir,
      adapter: await runtime.get(),
      securityConfig: null,
      config: { router, experimental: { rsc } },
      isLocalProject: true,
    };
    const { response } = await new SSRHandler().handle(
      new Request("http://localhost/text"),
      context,
    );
    await check(response);
  }, { prefix: "vf-mdx-provider-" });
}

const PROCESSORS = {
  ContentProcessor: new MdxContentProcessor(),
  CSSProcessor: new TailwindCSSProcessor(),
};

/** Compiles MDX that cannot see an `MDXProvider`. */
class ProviderBlindProcessor extends MdxContentProcessor {
  override compileMdx({ providerImportSource: _, ...options }: ContentCompileOptions) {
    return super.compileMdx(options);
  }
}

describe("MDXProvider around MDX pages", () => {
  const previous = new Map<string, unknown>();
  beforeAll(() => {
    for (const [name, processor] of Object.entries(PROCESSORS)) {
      previous.set(name, tryResolve(name));
      register(name, processor);
    }
  });
  afterAll(() => {
    for (const [name, processor] of previous) {
      if (processor === undefined) unregister(name);
      else register(name, processor);
    }
  });

  for (const rsc of [false, true]) {
    describe(`server components ${rsc ? "on" : "off"}`, () => {
      for (const [name, { router, files }] of Object.entries(SITES)) {
        it(`applies in ${name}, in a local project`, () =>
          requestLocalPage(router, rsc, files, assertProvided));

        for (const environment of ["preview", "production"] as const) {
          it(`applies in ${name}, in a stored ${environment} site`, () =>
            withStoredSite(
              { name: uniqueName(), router, environment, rsc, files },
              async (request) => await assertProvided(await request("/text")),
            ));
        }
      }
    });
  }

  for (const router of ["pages", "app"] as const) {
    for (const environment of ["preview", "production"] as const) {
      it(`leaves a page of the ${router} router without a provider as it was, in ${environment}`, async () => {
        const files: Files = router === "pages"
          ? { "pages/text.mdx": "# Heading\n\nA *short* text\n" }
          : { "app/text/page.mdx": "# Heading\n\nA *short* text\n", "app/layout.tsx": ROOT };
        const documentWith = async (processor: MdxContentProcessor): Promise<string> => {
          register("ContentProcessor", processor);
          const name = uniqueName();
          let html = "";
          await withStoredSite({ name, router, environment, files }, async (request) => {
            const response = await request("/text");
            assertEquals(response.status, 200);
            html = await response.text();
            if (router === "pages") return;
            // This endpoint calls the page's components itself, without React.
            const payload = await request("/_veryfront/rsc/render/text");
            assertEquals(payload.status, 200);
            html += await payload.text();
          });
          // The project's name and the nonces differ between any two documents.
          return html.replaceAll(name, "site").replace(/nonce="[^"]*"/g, "");
        };
        try {
          const before = await documentWith(new ProviderBlindProcessor());
          assertStringIncludes(before, "Heading</h1>");
          assertEquals(await documentWith(PROCESSORS.ContentProcessor), before);
        } finally {
          register("ContentProcessor", PROCESSORS.ContentProcessor);
        }
      });
    }
  }

  it("applies in a page that the server component endpoint renders", () =>
    withStoredSite({
      name: uniqueName(),
      router: "app",
      environment: "production",
      files: {
        "app/layout.tsx": ROOT,
        "app/text/page.tsx": `import Note from "../../content/note.mdx";
import Provider from "../../ui/provider.tsx";
export default function Page() { return <Provider><Note /></Provider>; }
`,
        "content/note.mdx": "# Heading\n",
        "ui/provider.tsx": `import { MDXProvider } from "veryfront/mdx";
const components = { h1: (props) => <h1 data-own="yes" {...props} /> };
export default ({ children }) => <MDXProvider components={components}>{children}</MDXProvider>;
`,
      },
    }, async (request) => {
      const { html } = await (await request("/_veryfront/rsc/render/text")).json();
      assertEquals(html, '<h1 data-own="yes" id="heading">Heading</h1>');
    }));

  describe("in the browser", () => {
    let browser: Awaited<ReturnType<typeof launchChromium>> = null;
    beforeAll(async () => {
      browser = await launchChromium();
      if (!browser) throw new Error("This integration test requires Chromium");
    });
    afterAll(() => closeChromium(browser));

    for (const [name, { router, files, staticInBrowser }] of Object.entries(SITES)) {
      for (const environment of ["preview", "production"] as const) {
        it(`stays applied in ${name}, in a stored ${environment} site`, async () => {
          const release = environment === "production"
            ? await buildRelease({ config: { router, experimental: { rsc: true } }, files })
            : undefined;
          const assets = new Map<string, string>();
          for (const text of release?.uploads ?? []) assets.set(await computeHash(text), text);
          try {
            await withStoredSite(
              { name: uniqueName(), router, environment, files, release, allHandlers: true },
              async (request) =>
                await assertProvidedInBrowser(browser!, request, assets, !staticInBrowser),
            );
          } finally {
            await release?.dispose();
          }
        });
      }
    }
  });
});
