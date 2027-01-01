import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { FakeTime } from "#std/testing/time";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { getReleaseManifestForPage } from "#veryfront/modules/server/project-browser-modules.ts";
import { registerManifestFetcherForRelease } from "#veryfront/release-assets/manifest-cache.ts";
import {
  buildRelease,
  registerBuildExtensions,
} from "../modules/page-module-imports.test-helpers.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const view = (text: string) =>
  `"use client";\nexport default function View() { return <b onClick={() => 1}>${text}</b>; }`;
const home = (up: string) =>
  `import First from "${up}components/First.tsx";
export default function Page() { return <main>HOME<First /><script type="module" src="/_vf_modules/lib/widget.js" /></main>; }`;
const second = (up: string) =>
  `import Second from "${up}components/Second.tsx";
export default function Page() { return <main>SECOND<Second /></main>; }`;

const COMMON = {
  "middleware.ts": "export default async (_c, next) => await next();",
  "components/First.tsx": view("FIRST"),
  "components/Second.tsx": view("SECOND"),
  "components/Card.snippet.mdx": `import First from "@/components/First.tsx";\n\n<First />\n`,
  "lib/value.ts": `export const value = "VALUE";`,
  "lib/widget.ts": `import { value } from "./value.ts";\nglobalThis.widget = value;`,
};
const FILES: Record<"pages" | "app", Record<string, string>> = {
  pages: {
    ...COMMON,
    "pages/layout.tsx": `export default ({ children }) => <section>{children}</section>;`,
    "pages/index.tsx": home("../"),
    "pages/second.tsx": second("../"),
  },
  app: {
    ...COMMON,
    "app/layout.tsx":
      `export default function Layout({ children }) { return <html><body>{children}</body></html>; }`,
    "app/page.tsx": home("../"),
    "app/second/page.tsx": second("../../"),
    "app/client/page.tsx": view("CLIENT"),
  },
};

const ADDRESSES = [
  "/",
  "/second",
  "/?studio_embed=true",
  "/_veryfront/page-data/second.json",
  "/_veryfront/page-data/client.json",
  "/@/components/Card.snippet.mdx",
  "/_vf_modules/components/Second.js",
  "/_vf_modules/lib/widget.js",
  "/_vf_modules/lib/widget.js?v=1",
  "/_vf_modules/lib/missing.js",
  "/_vf_modules/middleware.js",
  "/_veryfront/pages/second.js",
  "/_veryfront/pages/missing.js",
  "/_veryfront/rsc/manifest",
  "/_veryfront/rsc/module?rel=app%2Fclient%2Fpage.tsx",
  "/_veryfront/rsc/module?rel=app%2Fmissing.tsx",
];

const withoutSnippetId = (text: string) => text.replace(/_snippets\/\w+\.js.*/g, "_snippets/ID.js");

/** The project files that an answer names, how many hashes, and the module addresses. */
function describeBody(text: string): string[] {
  const named = Object.values(FILES).flatMap(Object.keys).filter((path) => text.includes(path));
  const hashes = new Set(text.match(/\/_vf\/assets\/[0-9a-f]{64}\.js/g));
  const addresses = new Set(text.match(/\/_vf_modules\/(?!_veryfront)[\w/.-]+/g));
  return [
    [...new Set(named)].toSorted().join(" "),
    String(hashes.size),
    [...addresses].map(withoutSnippetId).toSorted().join(" "),
  ];
}

describe("addresses of a published site's browser files", () => {
  beforeAll(registerBuildExtensions);

  for (const router of ["pages", "app"] as const) {
    it(`answers as recorded with the ${router} router`, async () => {
      const files = FILES[router];
      const rsc = router === "app";
      const release = await buildRelease({ config: { router, experimental: { rsc } }, files });
      const answers: Record<string, string> = {};
      try {
        await withStoredSite(
          {
            name: `addresses-${crypto.randomUUID()}`,
            router,
            rsc,
            environment: "production",
            files,
            release,
            allHandlers: true,
          },
          async (request) => {
            const addresses = [...ADDRESSES];
            // Grows by the address of the snippet.
            for (const address of addresses) {
              const response = await request(address);
              const body = await response.text();
              if (address.includes(".snippet.")) {
                addresses.push(/\/_vf_modules\/_snippets\/\w+\.js[^"'\\]*/.exec(body)![0]);
              }
              const describeHead = ({ status, headers }: Response) =>
                [status, headers.get("content-type"), headers.get("cache-control")].map(String);
              const head = describeHead(response);
              answers[withoutSnippetId(address)] = [...head, ...describeBody(body)].join(" | ");
              //DUMP
              const withoutBody = await request(address, "HEAD");
              await withoutBody.body?.cancel();
              assertEquals(describeHead(withoutBody), head, address);
            }
          },
        );
      } finally {
        await release.dispose();
      }
      assertEquals(answers, RECORDED[router]);
    });
  }

  it("asks for a manifest that could not be read once in 30 seconds", async () => {
    using time = new FakeTime();
    let reads = 0;
    const remove = registerManifestFetcherForRelease("unread", () => {
      reads++;
      return Promise.reject(new Error("The storage did not answer"));
    });
    try {
      const visit = () =>
        getReleaseManifestForPage("unread", {
          adapter: denoAdapter,
          projectDir: "/project",
          projectId: "project",
        });
      const counts: number[] = [];
      for (const seconds of [0, 6, 20, 6]) {
        await time.tickAsync(seconds * 1000);
        assertEquals(await visit(), null);
        counts.push(reads);
      }
      assertEquals(counts, [1, 1, 1, 2]);
    } finally {
      remove?.();
    }
  });
});

/** Recorded before pages could list only their own files. */
const RECORDED: Record<string, Record<string, string>> = {
  "pages": {
    "/":
      "200 | text/html; charset=utf-8 | public, max-age=0 | components/Card.snippet.mdx components/First.tsx components/Second.tsx lib/value.ts lib/widget.ts pages/index.tsx pages/layout.tsx pages/second.tsx | 8 | /_vf_modules/lib/widget.js",
    "/second":
      "200 | text/html; charset=utf-8 | public, max-age=0 | components/Card.snippet.mdx components/First.tsx components/Second.tsx lib/value.ts lib/widget.ts pages/index.tsx pages/layout.tsx pages/second.tsx | 8 | ",
    "/?studio_embed=true":
      "200 | text/html; charset=utf-8 | public, max-age=0 | pages/index.tsx pages/layout.tsx | 0 | /_vf_modules/lib/widget.js /_vf_modules/pages/index.js /_vf_modules/pages/layout.js",
    "/_veryfront/page-data/second.json":
      "200 | application/json | public, max-age=60, stale-while-revalidate=1800 | components/Card.snippet.mdx components/First.tsx components/Second.tsx lib/value.ts lib/widget.ts pages/index.tsx pages/layout.tsx pages/second.tsx | 8 | ",
    "/_veryfront/page-data/client.json": "404 | application/json; charset=utf-8 | null |  | 0 | ",
    "/@/components/Card.snippet.mdx":
      "200 | text/html; charset=utf-8 | no-cache, no-store, must-revalidate | components/Card.snippet.mdx | 0 | /_vf_modules/_snippets/ID.js",
    "/_vf_modules/components/Second.js":
      "200 | application/javascript; charset=utf-8 | no-cache |  | 0 | ",
    "/_vf_modules/lib/widget.js":
      "200 | application/javascript; charset=utf-8 | no-cache | lib/value.ts | 0 | /_vf_modules/lib/value.ts.js",
    "/_vf_modules/lib/widget.js?v=1":
      "200 | application/javascript; charset=utf-8 | no-cache | lib/value.ts | 0 | /_vf_modules/lib/value.ts.js",
    "/_vf_modules/lib/missing.js": "404 | text/plain; charset=utf-8 | no-store |  | 0 | ",
    "/_vf_modules/middleware.js": "404 | text/plain; charset=utf-8 | no-store |  | 0 | ",
    "/_veryfront/pages/second.js":
      "200 | application/javascript; charset=utf-8 | public, max-age=0 | components/Second.tsx | 0 | ",
    "/_veryfront/pages/missing.js": "404 | text/plain; charset=utf-8 | null |  | 0 | ",
    "/_veryfront/rsc/manifest": "404 | text/plain;charset=UTF-8 | null |  | 0 | ",
    "/_veryfront/rsc/module?rel=app%2Fclient%2Fpage.tsx":
      "404 | text/plain;charset=UTF-8 | no-store |  | 0 | ",
    "/_veryfront/rsc/module?rel=app%2Fmissing.tsx":
      "404 | text/plain;charset=UTF-8 | no-store |  | 0 | ",
    "/_vf_modules/_snippets/ID.js":
      "200 | application/javascript; charset=utf-8 | no-cache | components/First.tsx | 0 | /_vf_modules/components/First.tsx.js",
  },
  "app": {
    "/":
      "200 | text/html; charset=utf-8 | public, max-age=0 | app/page.tsx components/First.tsx | 1 | /_vf_modules/components/First.tsx.js /_vf_modules/lib/widget.js",
    "/second":
      "200 | text/html; charset=utf-8 | public, max-age=0 | app/second/page.tsx components/Second.tsx | 1 | /_vf_modules/components/Second.tsx.js",
    "/?studio_embed=true":
      "200 | text/html; charset=utf-8 | public, max-age=0 | app/page.tsx | 0 | /_vf_modules/lib/widget.js",
    "/_veryfront/page-data/second.json":
      "200 | application/json | public, max-age=60, stale-while-revalidate=1800 | app/client/page.tsx app/layout.tsx app/second/page.tsx components/Card.snippet.mdx components/First.tsx components/Second.tsx lib/value.ts lib/widget.ts | 6 | ",
    "/_veryfront/page-data/client.json":
      "200 | application/json | public, max-age=60, stale-while-revalidate=1800 | app/client/page.tsx components/Card.snippet.mdx components/First.tsx components/Second.tsx lib/value.ts lib/widget.ts | 6 | ",
    "/@/components/Card.snippet.mdx":
      "200 | text/html; charset=utf-8 | no-cache, no-store, must-revalidate | components/Card.snippet.mdx | 0 | /_vf_modules/_snippets/ID.js",
    "/_vf_modules/components/Second.js":
      "200 | application/javascript; charset=utf-8 | no-cache |  | 0 | ",
    "/_vf_modules/lib/widget.js":
      "200 | application/javascript; charset=utf-8 | no-cache | lib/value.ts | 0 | /_vf_modules/lib/value.ts.js",
    "/_vf_modules/lib/widget.js?v=1":
      "200 | application/javascript; charset=utf-8 | no-cache | lib/value.ts | 0 | /_vf_modules/lib/value.ts.js",
    "/_vf_modules/lib/missing.js": "404 | text/plain; charset=utf-8 | no-store |  | 0 | ",
    "/_vf_modules/middleware.js": "404 | text/plain; charset=utf-8 | no-store |  | 0 | ",
    "/_veryfront/pages/second.js": "404 | text/plain; charset=utf-8 | null |  | 0 | ",
    "/_veryfront/pages/missing.js": "404 | text/plain; charset=utf-8 | null |  | 0 | ",
    "/_veryfront/rsc/manifest":
      "200 | application/json | private, no-cache, must-revalidate | app/client/page.tsx | 0 | ",
    "/_veryfront/rsc/module?rel=app%2Fclient%2Fpage.tsx":
      "200 | application/javascript; charset=utf-8 | private, no-cache, must-revalidate | app/client/page.tsx | 0 | ",
    "/_veryfront/rsc/module?rel=app%2Fmissing.tsx":
      "404 | text/plain;charset=UTF-8 | no-store |  | 0 | ",
    "/_vf_modules/_snippets/ID.js":
      "200 | application/javascript; charset=utf-8 | no-cache | components/First.tsx | 0 | /_vf_modules/components/First.tsx.js",
  },
};
