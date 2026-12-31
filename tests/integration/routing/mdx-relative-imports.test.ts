import "#veryfront/schemas/_test-setup.ts";
import { MdxContentProcessor } from "@veryfront/ext-content-mdx";
import { TailwindCSSProcessor } from "@veryfront/ext-css-tailwind";
import { register, tryResolve, unregister } from "#veryfront/extensions/contracts.ts";
import { runtime } from "#veryfront/platform/adapters/detect.ts";
import { mkdir, writeTextFile } from "#veryfront/platform/compat/fs.ts";
import { SSRHandler } from "#veryfront/server/handlers/request/ssr/ssr.handler.ts";
import { assertEquals, assertExists, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import { dirname } from "#veryfront/compat/path";
import { withTempDir } from "#veryfront/testing/deno-compat.ts";
import type { HandlerContext } from "#veryfront/types";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const VALUE = "imported-value";
const ROUTERS = ["app", "pages"] as const;

/** What `lib/data.ts` contains: nothing else to load, or another project file. */
const DATA = {
  flat: `export const value = "${VALUE}";`,
  "nested relative": `import { more } from "./more.ts";\nexport const value = more;`,
  "nested alias": `import { more } from "@/lib/more.ts";\nexport const value = more;`,
  "dynamic relative": `const { more } = await import("./more.ts");\nexport const value = more;`,
  "nested bare builtin":
    `import fs from "fs";\nimport { more } from "./more.ts";\nexport const value = fs ? more : "";`,
};

/** Other ways to name the imported file, which local projects accept. */
const LOCAL_FORMS: Record<string, { specifier: string; files: Record<string, string> }> = {
  "a TypeScript file by its .js name": {
    specifier: "data.js",
    files: { "lib/data.ts": DATA.flat },
  },
  "a file with an encoded space in its name": {
    specifier: "my%20data.ts",
    files: { "lib/my data.ts": DATA.flat },
  },
  "a file without its extension": {
    specifier: "data",
    files: { "lib/data.ts": DATA.flat },
  },
  "a folder's index file": {
    specifier: "data",
    files: { "lib/data/index.ts": DATA.flat },
  },
  "a component that imports another project file": {
    specifier: "data.tsx",
    files: {
      "lib/data.tsx": `import { more } from "./more.ts";\nexport const value = <>{more}</>;`,
      "lib/more.ts": `export const more = "${VALUE}";`,
    },
  },
};

/**
 * Forms that depend on how the imported file loads. The App Router with server
 * components loads every file another way, so they are left out there.
 */
const FILE_FORMS: typeof LOCAL_FORMS = {
  "a dynamic project import with an unused optional package": {
    specifier: "data.ts",
    files: {
      "lib/data.ts":
        `export const load = () => import("vf-not-installed-package");\nconst { more } = await import("./more.ts");\nexport const value = more;`,
      "lib/more.ts": `export const more = "${VALUE}";`,
    },
  },
  "a dynamic project import with a caught optional package": {
    specifier: "data.ts",
    files: {
      "lib/data.ts":
        `const { more } = await import("./more.ts");\ntry { await import("vf-not-installed-package"); } catch {}\nexport const value = more;`,
      "lib/more.ts": `export const more = "${VALUE}";`,
    },
  },
  "a dynamic project import with an unused project import": {
    specifier: "data.ts",
    files: {
      "lib/data.ts":
        `export const load = () => import("./missing.txt");\nconst { more } = await import("./more.ts");\nexport const value = more;`,
      "lib/more.ts": `export const more = "${VALUE}";`,
    },
  },
  "a dynamic project import with a caught project import": {
    specifier: "data.ts",
    files: {
      "lib/data.ts":
        `let rejected = false;\ntry { await import("./missing.ts"); } catch { rejected = true; }\nconst { more } = await import("./more.ts");\nexport const value = rejected ? more : "missing import resolved";`,
      "lib/more.ts": `export const more = "${VALUE}";`,
    },
  },
  "a dynamic JavaScript import with a query and fragment next to a TypeScript file": {
    specifier: "data.ts",
    files: {
      "lib/data.ts":
        `const { more, url } = await import("./more.js?version=1#detail");\nexport const value = url.endsWith("?version=1#detail") ? more : "suffix changed";`,
      "lib/more.js": `export const more = "${VALUE}"; export const url = import.meta.url;`,
      "lib/more.ts": `export const more = "other-value"; export const url = import.meta.url;`,
    },
  },
  "a JavaScript file next to a TypeScript file": {
    specifier: "data.js",
    files: {
      "lib/data.js": `export const value = "${VALUE}";`,
      "lib/data.ts": `export const value = "other-value";`,
    },
  },
  "a nested JavaScript file next to a TypeScript file": {
    specifier: "data.js",
    files: {
      "lib/data.js": `import { more } from "./more.ts";\nexport const value = more;`,
      "lib/data.ts": `export const value = "other-value";`,
      "lib/more.ts": `export const more = "${VALUE}";`,
    },
  },
  "a native module that reads its own address": {
    specifier: "data.mjs",
    files: {
      "lib/data.mjs":
        `export const value = import.meta.url.endsWith("/lib/data.mjs") ? "${VALUE}" : "moved";`,
    },
  },
  "a file with an encoded space in its name that reads its own address": {
    specifier: "my%20data.ts",
    files: {
      "lib/my data.ts":
        `export const value: string = import.meta.url.endsWith("/lib/my%20data.ts") ? "${VALUE}" : "moved";`,
    },
  },
  "a file with an encoded space that imports relative JSON": {
    specifier: "my%20data.ts",
    files: {
      "lib/my data.ts":
        `import data from "./data.json" with { type: "json" };\nexport const value = data.value;`,
      "lib/data.json": JSON.stringify({ value: VALUE }),
    },
  },
  "a file that imports a built-in module without its prefix": {
    specifier: "data.ts",
    files: {
      "lib/data.ts":
        `import { basename } from "path";\nexport const value: string = basename("/lib/${VALUE}");`,
    },
  },
  "a file that uses React without importing it": {
    specifier: "data.ts",
    files: {
      "lib/data.ts": `export const value = React.createElement(React.Fragment, null, "${VALUE}");`,
    },
  },
  "a file that tries a package that is not installed": {
    specifier: "data.ts",
    files: {
      "lib/data.ts":
        `export let value = "other-value";\ntry {\n  await import("vf-not-installed-package");\n} catch {\n  value = "${VALUE}";\n}`,
    },
  },
  "a file with a project import that never runs": {
    specifier: "data.ts",
    files: {
      "lib/data.ts":
        `import type { Missing } from "./missing.ts";\nexport const load = () => import("./missing.txt");\nexport const value: Missing | string = "${VALUE}";`,
    },
  },
};

function siteFiles(router: "app" | "pages", data: string): Record<string, string> {
  const [page, specifier] = router === "app"
    ? ["app/text/page.mdx", "../../lib/data.ts"]
    : ["pages/text.mdx", "../lib/data.ts"];
  return {
    [page]: `import { value } from "${specifier}";\n\n# Text\n\n<p>Value {value}</p>\n`,
    "lib/data.ts": data,
    "lib/more.ts": `export const more = "${VALUE}";`,
  };
}

function layoutFiles(router: "app" | "pages", data: string): Record<string, string> {
  const page = router === "app" ? "app/text/page.mdx" : "pages/text.mdx";
  return {
    [page]: "# Text",
    [`${router}/layout.mdx`]: [
      'import { value } from "../lib/data.ts";',
      "",
      "<div>",
      "  <p>Value {value}</p>",
      "  {props.children}",
      "</div>",
    ].join("\n"),
    "lib/data.ts": data,
    "lib/more.ts": `export const more = "${VALUE}";`,
  };
}

async function assertRendered(response: Response | null | undefined): Promise<void> {
  assertExists(response);
  const html = (await response.text()).replaceAll("<!-- -->", "");
  assertEquals(response.status, 200);
  assertStringIncludes(html, `<p>Value ${VALUE}</p>`);
  assertStringIncludes(html, "Text</h1>");
}

/** Render `/text` of a project that lies in a folder, as local development does. */
async function renderLocalPage(
  router: "app" | "pages",
  rsc: boolean,
  files: Record<string, string>,
  prefix = "vf-mdx-imports-",
): Promise<void> {
  // The folder's unique name also keeps earlier runs' cached modules out.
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
    await assertRendered(response);
  }, { prefix });
}

interface Case {
  name: string;
  render: () => Promise<void>;
}

function localFormCases(router: "app" | "pages", rsc: boolean): Case[] {
  const forms = router === "app" && rsc ? LOCAL_FORMS : { ...LOCAL_FORMS, ...FILE_FORMS };
  return Object.entries(forms).map(([form, { specifier, files }]) => ({
    name: `load ${form} in a local project`,
    render: () => {
      const site = siteFiles(router, "");
      const page = Object.keys(site)[0]!;
      const source = site[page]!.replace("data.ts", specifier);
      return renderLocalPage(router, rsc, { [page]: source, ...files });
    },
  }));
}

function escapedImportCases(router: "app" | "pages", rsc: boolean): Case[] {
  const forms = {
    "nested alias": DATA["nested alias"],
    "nested extensionless": `import { more } from "./more";\nexport const value = more;`,
  };
  return Object.entries(forms).flatMap(([form, content]) => [
    {
      name: `load escaped project folder with ${form}`,
      render: () => renderLocalPage(router, rsc, siteFiles(router, content), "vf mdx imports-"),
    },
    ...["my data.ts", "größe.ts"].map((file) => ({
      name: `load escaped file name ${file} with ${form}`,
      render: () => {
        const site = siteFiles(router, content);
        const page = Object.keys(site)[0]!;
        site[page] = site[page]!.replace("data.ts", encodeURIComponent(file));
        delete site["lib/data.ts"];
        site[`lib/${file}`] = content;
        return renderLocalPage(router, rsc, site);
      },
    })),
  ]);
}

/** Imports that load through more than one file, or name a file another way. */
const ESCAPED_FOLDER_FORMS: typeof LOCAL_FORMS = {
  "a deeper nested alias": {
    specifier: "data.ts",
    files: {
      "lib/data.ts": `import { more } from "./mid.ts";\nexport const value = more;`,
      "lib/mid.ts": `export { more } from "@/lib/more.ts";`,
    },
  },
  "an alias in a nested ES module": {
    specifier: "data.ts",
    files: {
      "lib/data.ts": 'export { more as value } from "./mid.mjs";',
      "lib/mid.mjs": 'export { more } from "@/lib/more.ts";',
    },
  },
  "a deeper nested extensionless import": {
    specifier: "data.ts",
    files: {
      "lib/data.ts": `import { more } from "./mid.ts";\nexport const value = more;`,
      "lib/mid.ts": `export { more } from "./more";`,
    },
  },
  "a file without its extension": LOCAL_FORMS["a file without its extension"]!,
  "a TypeScript file by its .js name": LOCAL_FORMS["a TypeScript file by its .js name"]!,
  "a folder's index file": LOCAL_FORMS["a folder's index file"]!,
};

function escapedFolderCases(router: "app" | "pages", rsc: boolean): Case[] {
  const site = siteFiles(router, "");
  const page = Object.keys(site)[0]!;
  const mdxPage = site[page]!.replace("{ value }", "Data").replace("data.ts", "data.mdx")
    .replace("<p>Value {value}</p>", "<Data />");
  const mdx = (prefix: string): Case => ({
    name: `load an MDX file in a project folder named "${prefix}"`,
    render: () =>
      renderLocalPage(router, rsc, {
        [page]: mdxPage,
        "lib/data.mdx": `<p>Value ${VALUE}</p>\n`,
      }, prefix),
  });
  return [
    mdx("vf-mdx-imports-"),
    ...["vf mdx imports-", "vf-mdx-größe-"].flatMap((prefix) => [
      mdx(prefix),
      {
        name: `load a nested MDX file in a project folder named "${prefix}"`,
        render: () =>
          renderLocalPage(router, rsc, {
            [page]: mdxPage.replace("data.mdx", "data.ts"),
            "lib/data.ts": 'export { default } from "./more.mdx";',
            "lib/more.mdx": `<p>Value ${VALUE}</p>\n`,
          }, prefix),
      },
      ...Object.entries(ESCAPED_FOLDER_FORMS).map(([form, { specifier, files }]) => ({
        name: `load ${form} in a project folder named "${prefix}"`,
        render: () =>
          renderLocalPage(router, rsc, {
            [page]: site[page]!.replace("data.ts", specifier),
            "lib/more.ts": site["lib/more.ts"]!,
            ...files,
          }, prefix),
      })),
    ]),
  ];
}

function importCases(
  router: "app" | "pages",
  rsc: boolean,
  kind: "page" | "layout",
): Case[] {
  const filesFor = kind === "page" ? siteFiles : layoutFiles;
  return Object.entries(DATA).flatMap(([form, data]) => [
    {
      name: `load a ${form} ${kind} import in a local project`,
      render: () => renderLocalPage(router, rsc, filesFor(router, data)),
    },
    ...(["preview", "production"] as const).map((environment) => ({
      name: `load a ${form} ${kind} import in a stored ${environment} site`,
      render: () =>
        withStoredSite({
          name: `mdx-imports-${crypto.randomUUID().slice(0, 8)}`,
          router,
          environment,
          rsc,
          files: filesFor(router, data),
        }, async (request) => await assertRendered(await request("/text"))),
    })),
  ]);
}

const PROCESSORS = {
  ContentProcessor: new MdxContentProcessor(),
  CSSProcessor: new TailwindCSSProcessor(),
};

describe("relative imports in MDX pages and layouts", () => {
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

  for (const router of ROUTERS) {
    for (const rsc of [false, true]) {
      describe(`${router} router, server components ${rsc ? "on" : "off"}`, () => {
        for (
          const { name, render } of [
            ...localFormCases(router, rsc),
            ...escapedImportCases(router, rsc),
            ...escapedFolderCases(router, rsc),
            ...importCases(router, rsc, "page"),
            ...importCases(router, rsc, "layout"),
          ]
        ) {
          it(name, render);
        }
      });
    }
  }
});
