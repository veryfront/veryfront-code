import "#veryfront/schemas/_test-setup.ts";
import { MdxContentProcessor } from "@veryfront/ext-content-mdx";
import { TailwindCSSProcessor } from "@veryfront/ext-css-tailwind";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import type { ContentCompileOptions } from "#veryfront/extensions/content/index.ts";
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
import { withStoredSite } from "./stored-site.test-helpers.ts";

/** Compiles MDX as releases before 0.1.1299 did: it cannot see an `MDXProvider`. */
class ProviderBlindProcessor extends MdxContentProcessor {
  override compileMdx({ providerImportSource: _, ...options }: ContentCompileOptions) {
    return super.compileMdx(options);
  }
}

const PROCESSORS = {
  ContentProcessor: new MdxContentProcessor(),
  CSSProcessor: new TailwindCSSProcessor(),
};

/** `data-live` tells whether the browser runs the override. */
const PROVIDER = `import { useEffect, useState } from "react";
import { MDXProvider } from "veryfront/mdx";
function Heading(props) {
  const [live, setLive] = useState("no");
  useEffect(() => setLive("yes"), []);
  return <header data-live={live}><h1 {...props} /></header>;
}
const components = { h1: Heading, Card: "aside" };
export default function Provider({ children }) {
  return <MDXProvider components={components}>{children}</MDXProvider>;
}
`;
const PAGE = "# Heading\n";
const CARD_PAGE = "# Heading\n\n<Card>Inside</Card>\n";

const SITES: Record<string, Record<string, string>> = {
  "a layout that overrides an element": {
    "pages/text.mdx": PAGE,
    "pages/layout.tsx": PROVIDER,
  },
  "a layout that supplies a component": {
    "pages/text.mdx": CARD_PAGE,
    "pages/layout.tsx": PROVIDER,
  },
  "an App component": { "pages/text.mdx": CARD_PAGE, "components/app.tsx": PROVIDER },
  "a layout, for an imported MDX file": {
    "pages/text.mdx": `import Note from "../content/note.mdx";\n\n<Note />\n`,
    "content/note.mdx": CARD_PAGE,
    "pages/layout.tsx": PROVIDER,
  },
};

describe("MDXProvider in a release built before MDX used it", () => {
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

  for (const [name, files] of Object.entries(SITES)) {
    it(`stays applied in the browser in ${name}`, async () => {
      register("ContentProcessor", new ProviderBlindProcessor());
      const release = await buildRelease({ config: { router: "pages" }, files })
        .finally(() => register("ContentProcessor", PROCESSORS.ContentProcessor));
      const assets = new Map<string, string>();
      for (const text of release.uploads) assets.set(await computeHash(text), text);
      try {
        await withStoredSite({
          name: `older-mdx-${crypto.randomUUID().slice(0, 8)}`,
          router: "pages",
          environment: "production",
          files,
          release: { ...release, manifest: { ...release.manifest, builderVersion: "0.1.1298" } },
          allHandlers: true,
        }, async (request) => {
          const server = Deno.serve(
            { hostname: "127.0.0.1", port: 0, onListen() {} },
            ({ url, headers }) => {
              const { pathname, search } = new URL(url);
              const hash = /^\/_vf\/assets\/([0-9a-f]{64})\.js$/.exec(pathname)?.[1];
              const asset = hash && assets.get(hash);
              return asset
                ? new Response(asset, { headers: { "content-type": "text/javascript" } })
                : request(pathname + search, "GET", Object.fromEntries(headers));
            },
          );
          const page = await browser!.newPage();
          try {
            const diagnostics = captureBrowserDiagnostics(page);
            await installBrowserReactModules(page);
            const address = `http://127.0.0.1:${server.addr.port}/text`;
            const response = await page.goto(address, { waitUntil: "networkidle" });
            assertStringIncludes(await response!.text(), '<header data-live="no"><h1');
            const messages = getBrowserDiagnosticMessages(diagnostics);
            assertEquals(findHydrationOrCspFailures(messages), []);
            assertEquals(
              await page.locator('header[data-live="yes"] h1').count(),
              1,
              messages.join("\n"),
            );
            assertEquals(
              await page.locator("aside").count(),
              Object.values(files).includes(CARD_PAGE) ? 1 : 0,
            );
          } finally {
            await page.close();
            await server.shutdown();
          }
        });
      } finally {
        await release.dispose();
      }
    });
  }
});
