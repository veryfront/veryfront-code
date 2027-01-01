import "#veryfront/schemas/_test-setup.ts";
/**
 * npm packages and pinned React versions of pages rendered in the project
 * worker (`WORKER_ISOLATION_SSR`).
 *
 * The package registry is stubbed and no project installs a package, so every
 * package is linked into the page's module by the build. Hooks fail in a
 * second copy of React, so a component that calls one also shows that the
 * package uses the renderer's React.
 *
 * @module tests/integration/rendering/isolated-page-packages
 */

import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/compat/fs.ts";
import { dirname, join } from "#veryfront/compat/path";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { runWithExactSourceIntegrationPolicy } from "#veryfront/integrations/source-policy-context.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";
import {
  __setDependencyStoreForTests,
  createDependencyStore,
} from "#veryfront/transforms/dependency-store/index.ts";
import { hashDependencyPins } from "#veryfront/transforms/esm/dependency-snapshot.ts";
import { denoAdapter } from "#veryfront/platform/adapters/deno.ts";
import { prepareRenderModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { createRenderer } from "../../../src/rendering/index.ts";
import { withTestContext } from "../../_helpers/context.ts";

const ISOLATION_FLAGS = [
  "WORKER_ISOLATION_ENABLED",
  "WORKER_ISOLATION_DATA",
  "WORKER_ISOLATION_SSR",
] as const;

/** A component with a hook, as a published package imports React. */
const markdown = (version: string) =>
  `import { createElement, useState } from "react";
export default function Markdown({ children, plugins = [] }) {
  const [version] = useState("${version}");
  const text = plugins.reduce((value, plugin) => plugin(value), children);
  return createElement("article", { "data-version": version }, text);
}
`;

const PACKAGES: Record<string, string> = {
  "example-markdown@2.0.0": markdown("2.0.0"),
  "example-markdown@1.0.0": markdown("1.0.0"),
  "example-gfm@4.0.1": `export default function gfm(text) { return text.replaceAll("~", ""); }\n`,
  "example-version@1.0.0": `export default "1.0.0";\n`,
  "example-version@2.0.0": `export default "2.0.0";\n`,
  "example-schema@1.0.0": `$ZOD\nexport default typeof z;\n`,
  "example-target@1.0.0": `export default "$TARGET";\n`,
  "example-react-target@1.0.0": `import { useState } from "react";
/* $PATH */
export const useTarget = () => useState("$TARGET")[0];
`,
  "example-context@1.0.0": `import { createContext, useContext } from "react";
const Context = createContext("missing");
export const Provider = Context.Provider;
export const useValue = () => useContext(Context);
`,
  "example-portal@1.0.0":
    `import { createPortal } from "react-dom";\nexport const portal = createPortal;\n`,
  // A module the registry has already built names its React by path.
  "example-built@1.0.0":
    `import { useId } from "/react@18.3.1/es2022/react.mjs";\nexport const value = useId;\n`,
  // The published forms of libraries that read a bundler's mode.
  "jotai@2.10.3":
    `const mode = () => (import.meta.env ? import.meta.env.MODE : void 0) !== "production";
let count = 0;
export function atom(init) {
  const key = "atom" + ++count;
  return { init, toString() { return mode() && this.debugLabel ? key + ":" + this.debugLabel : key; } };
}
export const read = (value) => value.init + " " + Object.assign(value, { debugLabel: "a" });
`,
  "zustand@5.0.2": `export const create = (init) => () => init();
export const devtools = (init, options) =>
  (options?.enabled ?? (import.meta.env ? import.meta.env.MODE : void 0) !== "production") ? init : null;
`,
  "react@18.3.1": `export const useId = () => "18";\n`,
};

/** Answers as esm.sh does: an entry module that names the package's bundle. */
const registry = ((input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const pathname = decodeURIComponent(url.pathname);
  // A range gets the version listed for the package.
  const id = Object.keys(PACKAGES).find((candidate) => pathname.includes(`/${candidate}`)) ??
    Object.keys(PACKAGES).find((candidate) => {
      const name = candidate.slice(0, candidate.lastIndexOf("@"));
      return pathname === `/${name}` || pathname.startsWith(`/${name}@`);
    });
  if (url.hostname !== "esm.sh" || id === undefined) {
    return Promise.resolve(new Response("not found", { status: 404 }));
  }
  // Like a package whose Node build needs what the worker does not grant.
  // The registry leaves a dependency out of the bundle when the query says so.
  const external = (url.searchParams.get("external") ?? "").split(",");
  const code = PACKAGES[id]!
    .replace("$ZOD", external.includes("zod") ? `import { z } from "zod";` : `const z = "zod";`)
    .replace("$TARGET", url.searchParams.get("target") ?? "")
    .replace("$PATH", pathname);
  const headers = { "content-type": "application/javascript; charset=utf-8" };
  if (pathname.endsWith(".mjs")) return Promise.resolve(new Response(code, { headers }));
  const bundle = `/${id}/node${pathname.replaceAll("/", "-")}.mjs?${url.searchParams}`;
  return Promise.resolve(
    new Response(
      `export * from "${bundle}";\n` +
        (code.includes("export default") ? `export { default } from "${bundle}";\n` : ""),
      { headers: { ...headers, "x-esm-path": bundle } },
    ),
  );
}) as typeof globalThis.fetch;

function pinned(dependencies: Record<string, string>) {
  return {
    dependencyPinningCacheKey: `on:${hashDependencyPins(dependencies)}`,
    dependencyPinningDependencies: dependencies,
  };
}

type RequestOptions = Partial<ReturnType<typeof pinned>> & {
  environment?: "preview" | "production";
};

/** Render the home page of a project made of these files. */
async function renderHome(
  files: Record<string, string>,
  options: RequestOptions = {},
): Promise<string> {
  const [html] = await renderHomeEach(files, [options]);
  return html!;
}

/** Render the home page once with each of these options, on one renderer. */
async function renderHomeEach(
  files: Record<string, string>,
  requests: RequestOptions[],
): Promise<string[]> {
  const pages: string[] = [];
  await withTestContext("isolated-packages", async ({ projectDir }) => {
    for (const [path, source] of Object.entries(files)) {
      await mkdir(dirname(join(projectDir, path)), { recursive: true });
      await writeTextFile(join(projectDir, path), source);
    }
    const url = new URL("http://localhost/");
    const renderer = await createRenderer({ projectDir, mode: "production" });
    for (const options of requests) {
      const result = await withMockFetch(
        registry,
        () =>
          runWithExactSourceIntegrationPolicy(
            { schemaVersion: 1, mode: "unrestricted" },
            () =>
              renderer.renderPage("", {
                url,
                request: new Request(url),
                skipCacheCheck: true,
                skipCachePersist: true,
                ...options,
              }),
          ),
      );
      pages.push(result.html);
    }
  });
  return pages;
}

const markdownPage = (markdownSpecifier: string, gfmSpecifier: string) => ({
  "pages/index.tsx": `import Markdown from ${JSON.stringify(markdownSpecifier)};
import gfm from ${JSON.stringify(gfmSpecifier)};
export default function Page() {
  return <Markdown plugins={[gfm]}>~hello~</Markdown>;
}
`,
});

describe("npm packages of pages rendered in the project worker", () => {
  beforeEach(async () => {
    for (const flag of ISOLATION_FLAGS) Deno.env.set(flag, "1");
    await __resetPoolForTests();
    __setDependencyStoreForTests(
      createDependencyStore({ directory: await makeTempDir({ prefix: "dependency-store-" }) }),
    );
  });

  afterEach(async () => {
    for (const flag of ISOLATION_FLAGS) Deno.env.delete(flag);
    await __resetPoolForTests();
    __setDependencyStoreForTests();
  });

  const HTML = '<article data-version="2.0.0">hello</article>';

  for (const environment of ["production", "preview"] as const) {
    it(`renders packages that look up import.meta.env in ${environment}`, async () => {
      const page = (data: string) => ({
        "pages/index.tsx": `import { atom, read } from "jotai";
import { create, devtools } from "zustand/middleware";
const value = atom(0);
const useStore = create(devtools(() => "stored"));
${data}
export default function Page({ text = "" }) {
  return <p id="env">{read(value) + " " + useStore() + text}</p>;
}
`,
        "package.json": JSON.stringify({ dependencies: { jotai: "2.10.3", zustand: "5.0.2" } }),
      });
      const options = {
        ...pinned({ react: REACT_DEFAULT_VERSION, jotai: "2.10.3", zustand: "5.0.2" }),
        environment,
      };
      assertStringIncludes(
        await renderHome(page(""), options),
        ">0 atom1:a stored</p>",
      );
      assertStringIncludes(
        await renderHome(
          page(
            `export function getServerData() { return { props: { text: " " + read(value) } }; }`,
          ),
          options,
        ),
        ">0 atom1:a stored 0 atom1:a</p>",
      );
    });
  }

  it("resolves server-only markers in both data and render workers", async () => {
    const html = await renderHome({
      "lib/info.ts": `import "server-only";
import "npm:server-only";
import "server-only@0.0.1";
import "npm:server-only@0.0.1";
export function greeting() { return "hello"; }
`,
      "pages/index.tsx": `import { greeting } from "../lib/info.ts";
export function getServerData() { return { props: { text: greeting() } }; }
export default function Page({ text }) { return <p>{text + " " + greeting()}</p>; }
`,
    }, pinned({ react: REACT_DEFAULT_VERSION }));
    assertStringIncludes(html, "<p>hello hello</p>");
  });

  it("renders packages imported at a version, by npm: and by esm.sh URL", async () => {
    for (
      const [markdownSpecifier, gfmSpecifier] of [
        ["example-markdown@2.0.0", "npm:example-gfm@4.0.1"],
        ["https://esm.sh/example-markdown@2.0.0", "example-gfm@4.0.1"],
      ] as const
    ) {
      assertStringIncludes(await renderHome(markdownPage(markdownSpecifier, gfmSpecifier)), HTML);
    }
  });

  it("renders a package that uses React and is declared but not installed", async () => {
    const html = await renderHome({
      ...markdownPage("example-markdown", "example-gfm"),
      "package.json": JSON.stringify({
        dependencies: { "example-markdown": "2.0.0", "example-gfm": "4.0.1" },
      }),
    });
    assertStringIncludes(html, HTML);
  });

  it("renders with the versions a request pinned, not the ones package.json has now", async () => {
    const files = {
      "pages/index.tsx": `import Markdown from "example-markdown";
import gfm from "example-gfm";
export function getServerData() { return { props: { text: "~hello~" } }; }
export default function Page({ text }) { return <Markdown plugins={[gfm]}>{text}</Markdown>; }
`,
      "package.json": JSON.stringify({
        dependencies: { "example-markdown": "2.0.0", "example-gfm": "4.0.1" },
      }),
    };
    for (const version of ["1.0.0", "2.0.0"]) {
      const html = await renderHome(
        files,
        pinned({
          react: REACT_DEFAULT_VERSION,
          "example-markdown": version,
          "example-gfm": "4.0.1",
        }),
      );
      assertStringIncludes(html, `<article data-version="${version}">hello</article>`);
    }
  });

  it("fetches data with the versions each request pinned", async () => {
    const files = {
      "pages/index.tsx": `import version from "example-version";
export function getServerData() { return { props: { data: version } }; }
export default function Page({ data }) { return <p id="versions">{data + " " + version}</p>; }
`,
      "package.json": JSON.stringify({ dependencies: { "example-version": "2.0.0" } }),
    };
    const pages = await renderHomeEach(
      files,
      ["1.0.0", "2.0.0"].map((version) =>
        pinned({ react: REACT_DEFAULT_VERSION, "example-version": version })
      ),
    );
    assertStringIncludes(pages[0]!, '<p id="versions">1.0.0 1.0.0</p>');
    assertStringIncludes(pages[1]!, '<p id="versions">2.0.0 2.0.0</p>');
  });

  it("refuses a page pinned to another React version, naming it", async () => {
    const error = await assertRejects(() =>
      renderHome(
        { "pages/index.tsx": `export default function Page() { return <p>page</p>; }` },
        pinned({ react: "18.3.1" }),
      )
    );
    assertStringIncludes(String((error as Error).message), "does not support React 18.3.1");
  });

  it("links every spelling of the renderer's React to one instance", async () => {
    const html = await renderHome({
      "deno.json": JSON.stringify({
        imports: {
          mapped: `https://esm.sh/react@${REACT_DEFAULT_VERSION}`,
          "mapped-npm": `npm:react@${REACT_DEFAULT_VERSION}`,
        },
      }),
      "pages/index.tsx": `import React from "react";
import versioned, { useState } from "react@${REACT_DEFAULT_VERSION}";
import range from "npm:react@>=18";
import mappedNpm from "mapped-npm";
import remote from "https://esm.sh/react@19";
import mapped, { useMemo } from "mapped";
export default function Page() {
  const [count] = useState(1);
  const total = useMemo(() => count + 1, [count]);
  const one = [versioned, range, remote, mapped, mappedNpm].every((copy) => copy.useState === React.useState);
  return <p id="react">{String(one) + total}</p>;
}
`,
    });
    assertStringIncludes(html, '<p id="react">true2</p>');
  });

  it("links every spelling of the renderer's react-dom to one instance", async () => {
    const html = await renderHome({
      "pages/index.tsx": `import { portal } from "example-portal@1.0.0";
import { createPortal as named } from "react-dom";
import { createPortal as npm } from "npm:react-dom@19";
import { createPortal as remote } from "https://esm.sh/react-dom@${REACT_DEFAULT_VERSION}";
export default function Page() {
  return <p id="portal">{String([named, npm, remote].every((value) => value === portal))}</p>;
}
`,
    });
    assertStringIncludes(html, '<p id="portal">true</p>');
  });

  it("renders a remote module at a range when the store takes exact versions only", async () => {
    __setDependencyStoreForTests(
      createDependencyStore({
        directory: await makeTempDir({ prefix: "dependency-store-" }),
        exactVersionsOnly: true,
      }),
    );
    const html = await renderHome({
      "pages/index.tsx": `import gfm from "https://esm.sh/example-gfm@4";
export default function Page() { return <p id="range">{gfm("~hello~")}</p>; }
`,
    });
    assertStringIncludes(html, '<p id="range">hello</p>');
  });

  it("refuses an installed package at another version than the request pinned", async () => {
    const files = {
      "node_modules/example-gfm/package.json": JSON.stringify({
        name: "example-gfm",
        version: "4.0.2",
        type: "module",
        main: "index.js",
      }),
      "node_modules/example-gfm/index.js": `export default (text) => text;\n`,
      "pages/index.tsx": `import gfm from "example-gfm";
export default function Page() { return <p>{gfm("hello")}</p>; }
`,
    };
    const error = await assertRejects(() =>
      renderHome(files, pinned({ react: REACT_DEFAULT_VERSION, "example-gfm": "4.0.1" }))
    );
    assertStringIncludes(
      String((error as Error).message),
      'the package "example-gfm" at "4.0.1" with "4.0.2" installed',
    );
  });

  it("renders an esm.sh URL's build for a JavaScript target, whatever its query asks", async () => {
    const html = await renderHome({
      "pages/index.tsx": `import plain from "https://esm.sh/example-target@1.0.0";
import node from "https://esm.sh/example-target@1.0.0?target=node";
export default function Page() { return <p id="target">{plain + " " + node}</p>; }
`,
    });
    assertStringIncludes(html, '<p id="target">es2020 es2020</p>');
  });

  it("builds a page with an installed package declared with build metadata", async () => {
    await withTestContext("isolated-packages-metadata", async ({ projectDir }) => {
      const files = {
        "node_modules/example-gfm/package.json": JSON.stringify({
          name: "example-gfm",
          version: "4.0.1+build.1",
          type: "module",
          main: "index.js",
        }),
        "node_modules/example-gfm/index.js": `export default (text) => text;\n`,
        "package.json": JSON.stringify({ dependencies: { "example-gfm": "4.0.1+build.1" } }),
        "pages/index.tsx": `import gfm from "example-gfm";
export default function Page() { return <p>{gfm("hello")}</p>; }
`,
      };
      for (const [path, source] of Object.entries(files)) {
        await mkdir(dirname(join(projectDir, path)), { recursive: true });
        await writeTextFile(join(projectDir, path), source);
      }
      const { module } = await prepareRenderModule({
        projectDir,
        modulePath: join(projectDir, "pages/index.tsx"),
        adapter: denoAdapter,
      });
      assertStringIncludes(module.source, "example-gfm@4.0.1+build.1");
    });
  });

  it("links the server build of a package that uses React", async () => {
    const html = await renderHome({
      "pages/index.tsx":
        `import { useTarget as remote } from "https://esm.sh/example-react-target@1.0.0";
import { useTarget as named } from "example-react-target@1.0.0";
export default function Page() { return <p id="target">{remote() + " " + named()}</p>; }
`,
    });
    assertStringIncludes(html, '<p id="target">node node</p>');
  });

  it("renders a package that depends on zod when the project does not declare it", async () => {
    const html = await renderHome({
      "pages/index.tsx": `import schema from "https://esm.sh/example-schema@1.0.0";
export default function Page() { return <p id="schema">{schema}</p>; }
`,
    });
    assertStringIncludes(html, '<p id="schema">string</p>');
  });

  it("renders a remote package the import map puts in place of an installed one", async () => {
    const files = {
      "deno.json": JSON.stringify({
        imports: { "example-version": "https://esm.sh/example-version@1.0.0" },
      }),
      "node_modules/example-version/package.json": JSON.stringify({
        name: "example-version",
        version: "2.0.0",
        type: "module",
        main: "index.js",
        peerDependencies: { react: "*" },
      }),
      "node_modules/example-version/index.js": `export default "installed";\n`,
      "package.json": JSON.stringify({ dependencies: { "example-version": "1.0.0" } }),
      "pages/index.tsx": `import version from "example-version";
export function getServerData() { return { props: { data: version } }; }
export default function Page({ data }) { return <p id="mapped">{data + " " + version}</p>; }
`,
    };
    const requests = [
      {},
      pinned({ react: REACT_DEFAULT_VERSION, "example-version": "1.0.0" }),
    ];
    for (const html of await renderHomeEach(files, requests)) {
      assertStringIncludes(html, '<p id="mapped">1.0.0 1.0.0</p>');
    }
  });

  it("refuses data functions that use an installed package at another version", async () => {
    const files = {
      "node_modules/example-gfm/package.json": JSON.stringify({
        name: "example-gfm",
        version: "4.0.2",
        type: "module",
        main: "index.js",
      }),
      "node_modules/example-gfm/index.js": `export default (text) => text;\n`,
      "pages/index.tsx": `import gfm from "example-gfm";
export function getServerData() { return { props: { text: gfm("hello") } }; }
export default function Page({ text }) { return <p>{text}</p>; }
`,
    };
    const error = await assertRejects(() =>
      renderHome(files, pinned({ react: REACT_DEFAULT_VERSION, "example-gfm": "4.0.1" }))
    ) as Error & { slug?: string };
    assertStringIncludes(
      error.message,
      'the package "example-gfm" at "4.0.1" with "4.0.2" installed',
    );
    assertStringIncludes(error.message, "the page fails closed");
  });

  it("counts a package that uses React once against the build's dependencies", async () => {
    const parts = Array.from({ length: 70 }, (_, index) => index);
    const html = await renderHome({
      "pages/index.tsx": parts.map((part) =>
        `import { useTarget as use${part} } from "example-react-target@1.0.0/part${part}";\n`
      ).join("") +
        `const hooks = [${
          parts.map((part) => `use${part}`).join(", ")
        }];
export default function Page() { return <p id="count">{hooks.map((use) => use()).length}</p>; }
`,
    });
    assertStringIncludes(html, '<p id="count">70</p>');
  });

  it("links one copy of a package imported by URL, at a version and by name", async () => {
    const html = await renderHome({
      "package.json": JSON.stringify({ dependencies: { "example-context": "1.0.0" } }),
      "pages/index.tsx": `import { Provider } from "https://esm.sh/example-context@1.0.0";
import { useValue as versioned } from "example-context@1.0.0";
import { useValue as named } from "example-context";
import { useValue as external } from "https://esm.sh/example-context@1.0.0?external=react";
import { useValue as pinned } from "https://esm.sh/example-context@1.0.0?deps=react@19.2.4";
function Value() {
  return <p id="context">{[versioned(), named(), external(), pinned()].join(" ")}</p>;
}
export default function Page() { return <Provider value="provided"><Value /></Provider>; }
`,
    });
    assertStringIncludes(html, '<p id="context">provided provided provided provided</p>');
  });

  it("renders a project file the import map puts in place of an installed package", async () => {
    const files = {
      "deno.json": JSON.stringify({ imports: { "example-local": "./lib/local.ts" } }),
      "lib/local.ts": `export default "local";\n`,
      "node_modules/example-local/package.json": JSON.stringify({
        name: "example-local",
        version: "1.0.0",
        type: "module",
        main: "index.js",
      }),
      "node_modules/example-local/index.js": `export default "installed";\n`,
      "package.json": JSON.stringify({ dependencies: { "example-local": "workspace:*" } }),
      "pages/index.tsx": `import value from "example-local";
export default function Page() { return <p id="local">{value}</p>; }
`,
    };
    const requests = [
      {},
      pinned({ react: REACT_DEFAULT_VERSION, "example-local": "workspace:*" }),
      pinned({ react: REACT_DEFAULT_VERSION, "example-local": "2.0.0" }),
    ];
    for (const html of await renderHomeEach(files, requests)) {
      assertStringIncludes(html, '<p id="local">local</p>');
    }
  });

  it("checks an installed package whose import map entry is empty", async () => {
    const error = await assertRejects(() =>
      renderHome({
        "deno.json": JSON.stringify({ imports: { "example-gfm": "" } }),
        "node_modules/example-gfm/package.json": JSON.stringify({
          name: "example-gfm",
          version: "4.0.2",
          type: "module",
          main: "index.js",
        }),
        "node_modules/example-gfm/index.js": `export default (text) => text;\n`,
        "pages/index.tsx": `import gfm from "example-gfm";
export default function Page() { return <p>{gfm("hello")}</p>; }
`,
      }, pinned({ react: REACT_DEFAULT_VERSION, "example-gfm": "4.0.1" }))
    );
    assertStringIncludes(
      String((error as Error).message),
      'the package "example-gfm" at "4.0.1" with "4.0.2" installed',
    );
  });

  it("refuses an installed alias of another package, naming it", async () => {
    const files = {
      "node_modules/example-gfm/package.json": JSON.stringify({
        name: "example-fork",
        version: "4.0.1",
        type: "module",
        main: "index.js",
      }),
      "node_modules/example-gfm/index.js": `export default (text) => text;\n`,
      "package.json": JSON.stringify({
        dependencies: { "example-gfm": "npm:example-fork@4.0.1" },
      }),
      "pages/index.tsx": `import gfm from "example-gfm";
export default function Page() { return <p>{gfm("hello")}</p>; }
`,
    };
    const requests = [
      {},
      pinned({ react: REACT_DEFAULT_VERSION, "example-gfm": "npm:example-fork@4.0.1" }),
    ];
    for (const options of requests) {
      const error = await assertRejects(() => renderHome(files, options));
      assertStringIncludes(
        String((error as Error).message),
        'the package "example-gfm" at "npm:example-fork@4.0.1", which is not a registry version,',
      );
    }
  });

  it("refuses a declared range when the store takes exact versions only, naming it", async () => {
    __setDependencyStoreForTests(
      createDependencyStore({
        directory: await makeTempDir({ prefix: "dependency-store-" }),
        exactVersionsOnly: true,
      }),
    );
    const error = await assertRejects(() =>
      renderHome({
        "package.json": JSON.stringify({ dependencies: { "example-gfm": "^4.0.0" } }),
        "pages/index.tsx": `import gfm from "example-gfm";
export default function Page() { return <p>{gfm("hello")}</p>; }
`,
      })
    );
    assertStringIncludes(
      String((error as Error).message),
      'the package "example-gfm" at "^4.0.0", which is not an exact version,',
    );
  });

  it("refuses a package that is neither installed nor on the registry, naming it", async () => {
    const error = await assertRejects(() =>
      renderHome({
        "package.json": JSON.stringify({ dependencies: { "example-gfm": "workspace:*" } }),
        "pages/index.tsx": `import gfm from "example-gfm";
export default function Page() { return <p>{gfm("hello")}</p>; }
`,
      })
    );
    assertStringIncludes(
      String((error as Error).message),
      'the package "example-gfm" at "workspace:*", which is not installed,',
    );
  });

  for (
    const [name, source, refused] of [
      ["another React version", `import { useId as value } from "react@18.3.1";`, '"react@18.3.1"'],
      [
        "another React version by URL",
        `import { useId as value } from "https://esm.sh/react@18.3.1";`,
        '"react@18.3.1"',
      ],
      [
        "another React version behind an esm.sh prefix",
        `import { useId as value } from "https://esm.sh/stable/react@18.3.1";`,
        '"react@18.3.1" at that esm.sh path',
      ],
      [
        "a built module that names its own React",
        `import { value } from "https://esm.sh/example-built@1.0.0/es2022/example-built.mjs";`,
        '"react/es2022/react.mjs"',
      ],
      [
        "a built module by package name",
        `import { value } from "example-built@1.0.0/es2022/example-built.mjs";`,
        '"example-built/es2022/example-built.mjs"',
      ],
      [
        "another react-dom version",
        `import { createPortal as value } from "react-dom@18.3.1";`,
        '"react-dom@18.3.1"',
      ],
      [
        "react-dom/client by npm:",
        `import { createRoot as value } from "npm:react-dom/client";`,
        '"react-dom/client"',
      ],
    ] as const
  ) {
    it(`refuses a page importing ${name}, naming it`, async () => {
      const error = await assertRejects(() =>
        renderHome({
          "pages/index.tsx": `${source}
export default function Page() { return <p>{typeof value}</p>; }
`,
        })
      );
      assertStringIncludes(String((error as Error).message), `does not support ${refused}`);
      assertEquals((error as { slug?: string }).slug, "project-execution-unavailable");
    });
  }
});
