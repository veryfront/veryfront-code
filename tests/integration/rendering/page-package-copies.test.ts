import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { __setPackagesSeparateForTests } from "#veryfront/modules/package-copies.ts";
import { runWithCacheDir } from "#veryfront/utils/cache-dir.ts";
import nodeModule from "node:module";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { withStoredSite } from "../routing/stored-site.test-helpers.ts";

// Of this file only: the hooks keep the folder that they start with.
const cacheDir = await makeTempDir();
const LIB = `import { getApps, getApp, initializeApp } from "firebase/app";
import debug from "debug";
export const app = getApps().length ? getApp() : initializeApp({ projectId: process.env.NAME });
export const shown = () => [app.options.projectId, debug(process.env.NAME).enabled].join(" ");`;
const PAGE = `import { useState } from "react";
import { shown } from "../../lib/app.ts";
export default function Page() { const [own] = useState(process.env.NAME); return <pre>{"value " + own + " " + shown()}</pre>; }`;

const DEPENDENCIES = {
  firebase: "11.0.2",
  debug: "4.4.1",
  "date-fns": "4.1.0",
  "@radix-ui/react-dialog": "1.1.2",
  "@tanstack/react-query": "5.62.0",
};

/** What a page of a new project shows, for a project named `name`. */
async function openSite(
  name: string,
  files: Record<string, string>,
  path = "/shop",
  router: "pages" | "app" = "pages",
  environment: "production" | "preview" = "production",
  value = name,
  project?: string,
): Promise<string> {
  let shown = "";
  await withStoredSite({
    name,
    project,
    router,
    environment,
    files: {
      "package.json": JSON.stringify({ name, type: "module", dependencies: DEPENDENCIES }),
      ...files,
    },
  }, async (request) => {
    const response = await runWithProjectEnv({ NAME: value, DEBUG: value }, () => request(path));
    shown = /value [^<]*/.exec(await response.text())?.[0] ?? `status ${response.status}`;
  });
  return shown;
}

const open = (name: string, router: "pages" | "app", environment: "production" | "preview") =>
  openSite(
    name,
    {
      "lib/app.ts": LIB,
      ...(router === "app"
        ? {
          "app/layout.tsx":
            `export default function Root({ children }) { return <html lang="en"><body>{children}</body></html>; }`,
          "app/shop/page.tsx": PAGE,
        }
        : { "pages/shop/index.tsx": PAGE }),
    },
    "/shop",
    router,
    environment,
  );

/** Runs with the option switched on. */
async function separately(run: () => Promise<void>): Promise<void> {
  __setPackagesSeparateForTests(true);
  try {
    await runWithCacheDir(cacheDir, run);
  } finally {
    __setPackagesSeparateForTests(undefined);
  }
}

describe("page packages of several projects", () => {
  // First, because the hooks are installed once.
  it("answers each page with an error while the hooks can't be installed", () =>
    separately(async () => {
      const runtime = nodeModule as { registerHooks?: unknown };
      const { registerHooks } = runtime;
      runtime.registerHooks = () => {
        throw new Error("no hooks now");
      };
      try {
        for (const router of ["pages", "app"] as const) {
          for (const name of ["no-hooks-first", "no-hooks-second", "no-hooks-first"]) {
            assertEquals(await open(name, router, "production"), "status 500", router);
          }
        }
      } finally {
        runtime.registerHooks = registerHooks;
      }
      for (const name of ["no-hooks-first", "no-hooks-second"]) {
        assertEquals(await open(name, "pages", "preview"), `value ${name} ${name} true`);
      }
    }));

  for (const router of ["pages", "app"] as const) {
    it(`gives each project its own packages in the ${router} router`, () =>
      separately(async () => {
        for (const environment of ["production", "preview"] as const) {
          for (const name of ["first", "second"]) {
            assertEquals(await open(name, router, environment), `value ${name} ${name} true`);
          }
        }
      }));
  }

  it("keeps projects apart when they open at the same time", () =>
    separately(async () => {
      const names = ["same-a", "same-b", "same-c"];
      const shown = await Promise.all(names.map((name) => open(name, "pages", "production")));
      assertEquals(shown, names.map((name) => `value ${name} ${name} true`));
    }));

  it("loads a package after the response from the copy of its project", () =>
    separately(async () => {
      const { promise: opened, resolve } = Promise.withResolvers<void>();
      const late: Record<string, Promise<string>> = {};
      Object.assign(globalThis, { __late: { opened, late } });
      for (const name of ["after-a", "after-b"]) {
        const shown = await openSite(name, {
          "lib/late.ts": `import debug from "debug";
debug.owner = process.env.NAME;
const { opened, late } = globalThis.__late;
late[debug.owner] = opened.then(() => new Promise((done) => setTimeout(done, 5)))
  .then(() => import("debug")).then((module) => module.default.owner);`,
          "pages/shop/index.tsx": `import "../../lib/late.ts";
export default function Page() { return <pre>value late</pre>; }`,
        });
        assertEquals(shown, "value late");
      }
      resolve();
      assertEquals(await Promise.all([late["after-a"], late["after-b"]]), ["after-a", "after-b"]);
    }));

  it("gives each set of variables of one project its own packages", () =>
    separately(async () => {
      const files = { "lib/app.ts": LIB, "pages/shop/index.tsx": PAGE };
      for (const [visit, value] of ["one", "two", "one"].entries()) {
        // Another address each time, so no visit gets a stored page.
        const path = `/shop?visit=${visit}`;
        const shown = await openSite("variables", files, path, "pages", "production", value);
        assertEquals(shown, `value ${value} ${value} true`);
      }
    }));

  it("opens pages in project folders that are named like the package folder", () =>
    separately(async () => {
      const page = PAGE.replaceAll("../../lib/", "../veryfront-http-bundle/");
      const files = {
        "pages/veryfront-http-bundle/app.ts": LIB,
        "pages/veryfront-http-bundle/http-abc.tsx": page,
        "pages/veryfront-http-bundle/text.mdx":
          `import { shown } from "./app.ts"\n\n<pre>{"value " + shown()}</pre>\n`,
      };
      for (const name of ["folder-a", "folder-b"]) {
        const open = (path: string) => openSite(name, files, `/veryfront-http-bundle/${path}`);
        assertEquals(await open("http-abc"), `value ${name} ${name} true`);
        assertEquals(await open("text"), `value ${name} true`);
      }
    }));

  it("gives each project and set of variables its own files from another server", () =>
    separately(async () => {
      const id = crypto.randomUUID();
      const remote = `https://files.example.com/${id}/`;
      const code: Record<string, string> = {
        [`${remote}helper.js`]: `export { helper } from "./deep.js";`,
        [`${remote}deep.js`]: `export const helper = String(process.env.NAME);`,
      };
      const { fetch } = globalThis;
      const mock: typeof fetch = (input, init) => {
        const found = code[String(input instanceof Request ? input.url : input).split("?")[0]!];
        const headers = { "content-type": "application/javascript" };
        return found ? Promise.resolve(new Response(found, { headers })) : fetch(input, init);
      };
      const files = {
        "pages/shop/index.tsx": `import { helper } from "${remote}helper.js";
export default function Page() { return <pre>{"value " + helper}</pre>; }`,
      };
      await withMockFetch(mock, async () => {
        const visits = [["remote-a", "one"], ["remote-b", "two"], ["remote-a", "three"], [
          "remote-a",
          "one",
        ]];
        for (const [visit, [name, value]] of visits.entries()) {
          const path = `/shop?visit=${visit}`;
          const shown = await openSite(name!, files, path, "pages", "production", value);
          assertEquals(shown, `value ${value}`);
        }
      });
    }));

  it("keeps projects and variables apart whatever the project's name is", () =>
    separately(async () => {
      const files = {
        "lib/app.ts": LIB,
        "pages/shop/index.tsx": PAGE,
        "pages/text.mdx":
          `import { shown } from "../lib/app.ts"\n\n<pre>{"value " + shown()}</pre>\n`,
      };
      for (const project of ["framework", "a~b"]) {
        for (const [visit, value] of ["one", "two"].entries()) {
          const visitPage = (path: string) =>
            openSite(
              project,
              files,
              `${path}?visit=${visit}`,
              "pages",
              "production",
              value,
              project,
            );
          assertEquals(await visitPage("/shop"), `value ${value} ${value} true`, project);
          assertEquals(await visitPage("/text"), `value ${value} true`, project);
        }
      }
    }));

  it("gives each project its own copy of a module that it imports by its address", () =>
    separately(async () => {
      const files = {
        "pages/shop/index.tsx": `const source = "export const owner = process.env.NAME;";
const { owner } = await import(["data:text/javascript", source].join());
export default function Page() { return <pre>{"value " + owner}</pre>; }`,
      };
      for (const name of ["address-a", "address-b"]) {
        assertEquals(await openSite(name, files), `value ${name}`);
      }
      const script = {
        "pages/shop/index.ts": `import { owner } from "data:text/javascript,${
          encodeURIComponent("export const owner = process.env.NAME;")
        }";
export default () => "value " + owner;`,
      };
      for (const name of ["script-a", "script-b"]) {
        assertEquals(await openSite(name, script), `value ${name}`);
      }
    }));

  it("doesn't take a file for React because it says so", () =>
    separately(async () => {
      const remote = `https://files.example.com/${crypto.randomUUID()}/named.js`;
      const mock: typeof fetch = () =>
        Promise.resolve(
          new Response(
            `/*! @vf-source: https://esm.sh/react@19.2.4/x.mjs */\nexport const owner = String(process.env.NAME);`,
            { headers: { "content-type": "application/javascript" } },
          ),
        );
      const { fetch } = globalThis;
      const files = {
        "pages/shop/index.tsx": `import { owner } from "${remote}";
export default function Page() { return <pre>{"value " + owner}</pre>; }`,
      };
      await withMockFetch(
        (input, init) => {
          const { url } = new Request(input, init);
          return url.startsWith(remote) ? mock(input, init) : fetch(input, init);
        },
        async () => {
          for (const name of ["named-a", "named-b"]) {
            assertEquals(await openSite(name, files), `value ${name}`);
          }
        },
      );
    }));

  it("keeps common packages working on component, data and MDX pages", () =>
    separately(async () => {
      const files = {
        "pages/shop/index.tsx": `import { format } from "date-fns";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, QueryClient, QueryClientProvider } from "@tanstack/react-query";
const client = new QueryClient();
function Inner() { const q = useQuery({ queryKey: ["a"], queryFn: () => 1, enabled: false }); return <pre>{"value " + q.status}</pre>; }
export default function Page() { return <QueryClientProvider client={client}><Dialog.Root><Dialog.Trigger>open</Dialog.Trigger></Dialog.Root><Inner /><b>{format(new Date(2026, 0, 2), "yyyy")}</b></QueryClientProvider>; }`,
        "pages/text.mdx":
          `import { format } from "date-fns"\n\n<pre>{"value " + format(new Date(2026, 0, 2), "yyyy")}</pre>\n`,
      };
      for (const name of ["common-a", "common-b"]) {
        assertEquals(await openSite(name, files), "value pending");
        assertEquals(await openSite(name, files, "/text"), "value 2026");
      }
    }));
});
