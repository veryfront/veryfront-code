/**
 * Browser test: pages of one release that each list only their own modules.
 *
 * Serves the generated hydration runtime with a small stand-in for React. The
 * modules of a page exist only under the addresses its page lists; the module
 * server answers 404. A page that lost its list would render without its layout.
 */

import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { closeChromium, launchChromium } from "../../_helpers/playwright.ts";
import { generateProdHydrationModule } from "#veryfront/html/hydration-script-builder/prod-scripts.ts";

const PAGES = ["a", "b", "c"];
const LINKS = PAGES.map((name) => `<a id="to-${name}" href="/${name}">${name}</a>`).join(" ");

const STUBS: Record<string, string> = {
  "/react.js":
    `export const createElement = (type, props, ...children) => ({ type, props: { ...props, children: children.length ? children : props?.children } });`,
  "/react-dom-client.js": `
const text = (node) => {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(text).join("");
  return text(node.type(node.props));
};
export function createRoot(container) {
  return { render: (tree) => { container.innerHTML = text(tree); } };
}
export function hydrateRoot(container, tree) {
  const root = createRoot(container);
  root.render(tree);
  return root;
}`,
  "/router.js": `
export const RouterProvider = ({ children }) => children;
export const useRouter = () => ({});`,
  "/context.js": `export const PageContextProvider = ({ children }) => children;`,
};

function modulesOf(release: string, name: string): Record<string, string> {
  return {
    [`pages/${name}.tsx`]: `/_vf/assets/${release}-page-${name}.js`,
    [`layouts/${name}.tsx`]: `/_vf/assets/${release}-layout-${name}.js`,
  };
}

function assetSource(asset: string): string {
  const [release, kind, name] = asset.split("-");
  const label = `${kind} ${name} of ${release}`;
  return kind === "layout"
    ? `export default ({ children }) => ['<nav>${LINKS}</nav><p id="layout">${label}</p>', children];`
    : `export default () => '<p id="page">${label}</p>';`;
}

interface Site {
  /** The release that documents come from. */
  release: string;
  /** The release that page data comes from, if another. */
  dataRelease?: string;
  lists: "own" | "full";
  /** Whether Studio shows the page. */
  studioEmbed?: boolean;
  /** An asset whose answer waits until it is released. */
  hold?: { asset: string; promise: Promise<void>; resolve: () => void };
  /** Requests for assets and for the module server. */
  requests: string[];
}

function dataOf(site: Site, release: string, name: string) {
  const listed = site.lists === "own" ? [name] : PAGES;
  return {
    pagePath: `pages/${name}.tsx`,
    slug: name,
    params: {},
    props: {},
    layouts: [{ kind: "tsx", path: `layouts/${name}.tsx` }],
    releaseId: release,
    studioEmbed: site.studioEmbed,
    releaseAssetModules: Object.assign(
      {},
      ...listed.map((page) => modulesOf(release, page)),
    ),
  };
}

function documentOf(site: Site, name: string): string {
  const imports = {
    "react": "/react.js",
    "react-dom/client": "/react-dom-client.js",
    "veryfront/router": "/router.js",
    "veryfront/context": "/context.js",
  };
  return `<!doctype html><html><head>
<script type="importmap">${JSON.stringify({ imports })}</script></head>
<body><div id="root"><nav>${LINKS}</nav></div>
<script id="veryfront-hydration-data" type="application/json">${
    JSON.stringify(dataOf(site, site.release, name))
  }</script>
<script type="module" src="/hydration-runtime.js"></script></body></html>`;
}

function serve(site: Site): Deno.HttpServer<Deno.NetAddr> {
  const runtime = generateProdHydrationModule();
  const answer = (body: string, type: string, status = 200) =>
    new Response(body, { status, headers: { "content-type": type } });
  return Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async ({ url }) => {
      const { pathname } = new URL(url);
      if (pathname === "/hydration-runtime.js") {
        return answer(runtime, "text/javascript");
      }
      const stub = STUBS[pathname];
      if (stub) return answer(stub, "text/javascript");
      const data = /^\/_veryfront\/page-data\/(\w)\.json$/.exec(pathname);
      if (data) {
        return answer(
          JSON.stringify(dataOf(site, site.dataRelease ?? site.release, data[1]!)),
          "application/json",
        );
      }
      if (pathname.startsWith("/_vf")) site.requests.push(pathname);
      const asset = /^\/_vf\/assets\/(.+)\.js$/.exec(pathname)?.[1];
      if (asset) {
        if (site.hold?.asset === asset) await site.hold.promise;
        return answer(assetSource(asset), "text/javascript");
      }
      const page = /^\/(\w)$/.exec(pathname);
      return page ? answer(documentOf(site, page[1]!), "text/html") : answer("", "text/plain", 404);
    },
  );
}

type Page = import("npm:playwright@1.61.1").Page;

async function inBrowser(
  site: Site,
  visit: (page: Page, origin: string) => Promise<void>,
) {
  const server = serve(site);
  let browser: Awaited<ReturnType<typeof launchChromium>> = null;
  try {
    browser = await launchChromium();
    if (!browser) return;
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await visit(page, `http://127.0.0.1:${server.addr.port}`);
    assertEquals(
      site.requests.filter((path) => path.startsWith("/_vf_modules/")),
      [],
    );
  } finally {
    // The server stops only after its last answer.
    site.hold?.resolve();
    try {
      await closeChromium(browser);
    } finally {
      await server.shutdown();
    }
  }
}

async function shows(page: Page, name: string, release: string): Promise<void> {
  await page.waitForFunction(
    ([layout, content]) =>
      document.getElementById("layout")?.textContent === layout &&
      document.getElementById("page")?.textContent === content,
    [`layout ${name} of ${release}`, `page ${name} of ${release}`],
  );
}

/** Whether the document is still the one `mark` was called on. */
const mark = (page: Page) =>
  page.evaluate(() => {
    document.title = "same document";
  });
const isSameDocument = async (page: Page) => await page.title() === "same document";

describe("Browser: module lists of a release", () => {
  for (const lists of ["own", "full"] as const) {
    it(`keeps a loading page's layout when a link is prefetched (${lists} modules)`, async () => {
      const site: Site = {
        release: "one",
        lists,
        hold: { asset: "one-page-a", ...Promise.withResolvers<void>() },
        requests: [],
      };
      await inBrowser(site, async (page, origin) => {
        // The router prefetches the links of a document by itself.
        const prefetched = page.waitForResponse((answer) =>
          answer.url().endsWith("one-layout-b.js")
        );
        await page.goto(`${origin}/a`, { waitUntil: "commit" });
        await prefetched;
        site.hold!.resolve();
        await shows(page, "a", "one");
      });
    });

    it(`keeps every page whole through quick clicks and Back (${lists} modules)`, async () => {
      const site: Site = { release: "one", lists, requests: [] };
      await inBrowser(site, async (page, origin) => {
        await page.goto(`${origin}/a`);
        await shows(page, "a", "one");
        await mark(page);
        await page.evaluate(() => {
          document.getElementById("to-b")!.click();
          document.getElementById("to-c")!.click();
        });
        await shows(page, "c", "one");
        await page.click("#to-b");
        await shows(page, "b", "one");
        await page.goBack();
        await shows(page, "c", "one");
        await page.goForward();
        await shows(page, "b", "one");
        assertEquals(await isSameDocument(page), true);
      });
    });
  }

  it("opens the listed modules in Studio's view", async () => {
    const site: Site = { release: "one", lists: "own", studioEmbed: true, requests: [] };
    await inBrowser(site, async (page, origin) => {
      await page.goto(`${origin}/a`);
      await shows(page, "a", "one");
      await page.click("#to-b");
      await shows(page, "b", "one");
    });
  });

  it("finishes a loading page with its own release when a newer one arrives", async () => {
    const site: Site = {
      release: "one",
      dataRelease: "two",
      lists: "own",
      hold: { asset: "one-page-a", ...Promise.withResolvers<void>() },
      requests: [],
    };
    await inBrowser(site, async (page, origin) => {
      // The router prefetches the links of a document by itself.
      const prefetched = page.waitForResponse((answer) => answer.url().endsWith("two-layout-b.js"));
      await page.goto(`${origin}/a`, { waitUntil: "commit" });
      await prefetched;
      site.hold!.resolve();
      await shows(page, "a", "one");
      await page.click("#to-b");
      await shows(page, "b", "two");
    });
  });
});
