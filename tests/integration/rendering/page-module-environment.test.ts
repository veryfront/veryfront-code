import "../../_helpers/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import type { ComponentType } from "react";
import { loadModuleFromSource } from "#veryfront/modules/react-loader/index.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { getEnv } from "#veryfront/platform/compat/process.ts";
import { ComponentRegistry } from "#veryfront/rendering/ssr/component-registry.ts";
import type { VirtualModuleSystem } from "#veryfront/rendering/virtual-module-system.ts";
import { cacheNamespaceSegment } from "#veryfront/utils/hash-utils.ts";
import { withStoredSite } from "../routing/stored-site.test-helpers.ts";

const TOP = `const top = String(process.env.GREETING);`;
const HELPERS = {
  "lib/deep.ts": `export const deep = String(process.env.GREETING);`,
  "lib/helper.ts": `import { deep } from "./deep.ts"; export const helper = deep;
    (globalThis.__moduleLoads ??= []).push(deep);`,
};
const page = (helper: string) =>
  `import { helper } from "${helper}"; ${TOP}
export default function Page() { return <pre env-page={top} env-helper={helper}>page</pre>; }`;
const mdx = (helper: string) =>
  `import { helper } from "${helper}"\n\n<pre env-mdx={helper} env-now={process.env.GREETING}>x</pre>\n`;

const SITES = {
  pages: {
    ...HELPERS,
    "pages/tsx.tsx": page("../lib/helper.ts"),
    "pages/content.mdx": mdx("../lib/helper.ts"),
    "pages/data.tsx": `${TOP}
export function getServerData() { return { props: { value: top } }; }
export default function Page({ value }) { return <pre env-value={value}>data</pre>; }`,
  },
  app: {
    ...HELPERS,
    "app/layout.tsx": `${TOP}
export default function Root({ children }) {
  return <html lang="en"><body env-layout={top}><main>{children}</main></body></html>;
}`,
    "app/tsx/page.tsx": page("../../lib/helper.ts"),
    "app/client/page.tsx": `"use client";\n${page("../../lib/helper.ts")}`,
    "app/content/page.mdx": mdx("../../lib/helper.ts"),
  },
} as const;
const PATHS = {
  pages: ["/tsx", "/content", "/data"],
  app: ["/tsx", "/client", "/content"],
} as const;

/** The values that a page's elements show. */
function shown(html: string): string[] {
  const found = html.matchAll(
    /env-(?:page|helper|mdx|now|value|layout)="([^"]*)"/g,
  );
  return [...new Set([...found].map(([, value]) => value!))];
}

/** Compiled files have a hash of their content in the name. */
function withoutHashes(text: string): string {
  return text.replaceAll(/(?<=\.|v=)[0-9a-f]+(?=\.m?js|:)/g, "hash");
}

describe("page modules follow the project environment", () => {
  for (const router of ["pages", "app"] as const) {
    for (const environment of ["production", "preview"] as const) {
      it(`shows each environment its own values in the ${router} router, ${environment}`, async () => {
        await withStoredSite({
          name: "module-env",
          router,
          environment,
          files: SITES[router],
        }, async (request) => {
          let visit = 0;
          const open = async (path: string, greeting: string) => {
            const response = await runWithProjectEnv(
              { GREETING: greeting },
              () => request(`${path}?visit=${++visit}`),
            );
            const html = await response.text();
            assertEquals(response.status, 200, html.slice(0, 500));
            return shown(html);
          };
          for (const path of PATHS[router]) {
            for (const greeting of ["first", "second", "first", "changed"]) {
              assertEquals(await open(path, greeting), [greeting], `${path} ${greeting}`);
            }
            assertEquals(
              await Promise.all(["third", "second", "fourth"].map((value) => open(path, value))),
              [["third"], ["second"], ["fourth"]],
              path,
            );
          }
        });
      });
    }
  }

  it("loads one copy for first visits at the same time", async () => {
    const loads: string[] = [];
    Object.assign(globalThis, { __moduleLoads: loads });
    try {
      await withStoredSite({
        name: "module-env-once",
        router: "pages",
        environment: "production",
        files: SITES.pages,
      }, async (request) => {
        const open = async (path: string, greeting: string) => {
          const response = await runWithProjectEnv({ GREETING: greeting }, () => request(path));
          assertEquals(shown(await response.text()), [greeting]);
        };
        const count = (greeting: string) => loads.filter((value) => value === greeting).length;
        await open("/tsx?visit=0", "one");
        await open("/tsx?visit=1", "after");
        const visits = Array.from({ length: 8 }, (_, visit) => `/tsx?visit=${visit + 2}`);
        await Promise.all(visits.map((path) => open(path, "together")));
        assertEquals(count("together"), count("after"));
      });
    } finally {
      Reflect.deleteProperty(globalThis, "__moduleLoads");
    }
  });

  for (const environment of ["production", "preview"] as const) {
    it(`names no copy on an error page, ${environment}`, async () => {
      await withStoredSite({
        name: "module-env-error",
        router: "pages",
        environment,
        files: {
          "pages/index.tsx": `export default function Page() { return <p>Home</p>; }`,
          "pages/missing.tsx": `import { x } from "../lib/none.ts";
export default function Page() { return <p>{x}</p>; }`,
          "pages/throws.tsx": `throw new Error("at " + import.meta.url);`,
          "lib/label.ts": `export const label = "label";`,
          "pages/tsx.tsx": `import { none } from "../lib/label.ts";
export default function Page() { return <p>{none}</p>; }`,
          "pages/text.mdx": `import { none } from "../lib/label.ts"\n\n<p>{none}</p>\n`,
          "pages/data.tsx": `import { none } from "../lib/label.ts";
export function getServerData() { return { props: { none } }; }
export default function Page() { return <p>Data</p>; }`,
          "pages/_error.tsx": `export default function Failed({ err, error }) {
  const shown = err ?? error;
  return <pre>{"shown " + String(shown?.message) + String(shown?.detail) + String(shown?.cause?.message)}</pre>;
}`,
        },
      }, async (request) => {
        for (const greeting of ["first", "second"]) {
          for (const path of ["/", "/missing", "/throws", "/tsx", "/text", "/data"]) {
            const response = await runWithProjectEnv(
              { GREETING: greeting },
              () => request(`${path}?visit=${greeting}`),
            );
            const html = await response.text();
            const segments = ["release-release-1", "preview-main"].map((source) =>
              cacheNamespaceSegment(`${source}.env-2`)
            );
            for (const name of [".env-", ...segments]) {
              assertEquals(html.includes(name), false, `${path} ${response.status} ${html}`);
            }
          }
        }
      });
    });

    it(`names no copy in the error of a file that a page loads late, ${environment}`, async () => {
      const lib = {
        "lib/names.ts": `export const names = ["label"];`,
        "lib/late.ts": `import { none } from "./names.ts";\nexport const late = none;`,
      };
      const shown =
        `return <pre>{"shown " + String(error?.message) + String(error?.cause?.message)}</pre>;`;
      const sites = {
        pages: {
          "pages/index.tsx": `export async function getStaticData() {
  const { late } = await import("../lib/late.ts");
  return { props: { late } };
}
export default function Page() { return <p>Page</p>; }`,
          "pages/_error.tsx": `export default function Failed({ err, error = err }) { ${shown} }`,
          "components/button.snippet.mdx": `import { Button } from "../lib/Button.tsx"

<Button />
`,
          "lib/Button.tsx": `export async function Button() {
  const { late } = await import("./late.ts");
  return <button>{late}</button>;
}`,
        },
        app: {
          "app/page.tsx": `export default async function Page() {
  const { late } = await import("../lib/late.ts");
  return <p>{late}</p>;
}`,
          "app/error.tsx": `"use client";\nexport default function Failed({ error }) { ${shown} }`,
          "app/data/page.tsx": `export default function Page() { throw new Error("Page"); }`,
          "app/data/error.tsx": `export default async function Failed() {
  await import("../../lib/late.ts");
  return <p>Failed</p>;
}`,
          "app/render/page.tsx": `export default async function Page() {
  await import("../../lib/late.ts");
  return <p>Page</p>;
}`,
        },
      };
      const addresses = {
        pages: [
          ["/", /shown [^<]*/],
          ["/@components/button", /error-message">[^<]*/],
        ],
        app: [
          ["/", /shown [^<]*/],
          ["/_veryfront/page-data/data.json", /"cssError":"[^"]*/],
          ["/_veryfront/rsc/render/render", /"detail":"[^"]*/],
        ],
      } as const;
      const branches = environment === "preview" ? ["main", "feature/example"] : ["release-1"];
      for (const router of ["pages", "app"] as const) {
        const files = { ...lib, ...sites[router] };
        for (const source of branches) {
          const name = `module-env-late-${router}`;
          await withStoredSite({ name, router, environment, files, source }, async (request) => {
            for (const [path, pattern] of addresses[router]) {
              const texts: string[] = [];
              for (const greeting of ["first", "second"]) {
                const response = await runWithProjectEnv(
                  { GREETING: greeting },
                  () => request(`${path}?visit=${greeting}`),
                );
                texts.push(withoutHashes(pattern.exec(await response.text())?.[0] ?? ""));
              }
              assertStringIncludes(texts[0]!, "names", `${path} ${source}`);
              assertEquals(texts[1], texts[0], `${path} ${source}`);
            }
          });
        }
      }
    });

    it(`names no copy in the error of a snippet, ${environment}`, async () => {
      await withStoredSite({
        name: "module-env-snippet",
        router: "pages",
        environment,
        files: {
          "pages/index.tsx": `export default function Page() { return <p>Home</p>; }`,
          "lib/label.ts": `export const label = "label";`,
          "components/button.snippet.mdx":
            `import { none } from "../lib/label.ts"\n\n<p>{none}</p>\n`,
        },
      }, async (request) => {
        const texts: string[] = [];
        for (const greeting of ["first", "second"]) {
          const response = await runWithProjectEnv(
            { GREETING: greeting },
            () => request("/@components/button"),
          );
          const text = /error-message">([^<]*)/.exec(await response.text())?.[1] ?? "";
          texts.push(withoutHashes(text));
        }
        assertStringIncludes(texts[0]!, "none");
        assertEquals(texts[1], texts[0]);
      });
    });
  }

  it("keeps shared components with the environment that they were loaded for", async () => {
    const adapter = createMockAdapter();
    adapter.fs.files.set(
      "/project/components/Banner.tsx",
      "export default function Banner() { return null; }",
    );
    const registry = new ComponentRegistry(
      { registerModule: () => Promise.resolve() } as unknown as VirtualModuleSystem,
      3001,
      adapter,
      undefined,
      undefined,
      "module-env-registry",
      "branch:main",
      () => {
        const Component: ComponentType<Record<string, unknown>> = () => null;
        Component.displayName = getEnv("GREETING");
        return Promise.resolve(Component);
      },
    );
    await registry.loadFromDirectory("/project/components", true);
    const show = (greeting: string) =>
      runWithProjectEnv({ GREETING: greeting }, async () => {
        const key = await registry.prepareDependencySnapshot("off");
        return registry.getAllAsComponents(key).Banner?.displayName;
      });
    assertEquals(await Promise.all(["first", "second"].map(show)), ["first", "second"]);
    assertEquals([await show("first"), await show("second")], ["first", "second"]);
  });

  it("passes on the reason of an aborted load in every environment", async () => {
    for (const greeting of ["first", "second"]) {
      await runWithProjectEnv({ GREETING: greeting }, async () => {
        const reason = new DOMException("The visitor left", "AbortError");
        const failed = await loadModuleFromSource(
          "export default 1;",
          "/project/page.ts",
          "/project",
          createMockAdapter(),
          {
            dev: false,
            projectId: "module-env-abort",
            contentSourceId: "release-1",
            signal: AbortSignal.abort(reason),
          },
        ).catch((error) => error);
        assertEquals(failed === reason, true);
      });
    }
  });
});
