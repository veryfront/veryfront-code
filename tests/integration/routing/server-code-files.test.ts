import "../../_helpers/context.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { beforeAll, describe, it } from "#veryfront/testing/bdd.ts";
import {
  buildRelease,
  registerBuildExtensions,
} from "../modules/page-module-imports.test-helpers.ts";
import { withStoredSite } from "./stored-site.test-helpers.ts";

const at = "`/_vf_modules/${dir}/${name}.js`";
/** Samples of server code. Each reads from a folder of its own. */
const SERVER_CODE: Record<string, (dir: string) => string> = {
  parameter: (dir) => `const read = (dir, name) => fetch(${at}); await read("${dir}", id);`,
  "unpacked parameter": (dir) =>
    `const read = ({ dir, name }) => fetch(${at}); await read({ dir: "${dir}", name: id });`,
  "default folder": (dir) =>
    `const read = (name, dir = "${dir}") => fetch(${at}); await read(id); await read(id, "x");`,
  "rest arguments": (dir) =>
    `const read = (...[dir, name]) => fetch(${at}); await read("${dir}", id);`,
  "folder from a helper": (dir) =>
    `const folder = (kind) => { switch (kind) { case "a": return "${dir}"; default: throw new Error(kind); } };
const name = id; const dir = folder("a"); await fetch(${at});`,
  "settings from a helper": (dir) =>
    `const settings = () => ({ dir: "${dir}" }); const { dir } = settings(); const name = id; await fetch(${at});`,
  "table of rows": (dir) =>
    `const rows = [{ dir: "${dir}", name: "value" }, { dir: "x", name: "y" }];
await Promise.all(rows.map(({ dir, name }) => fetch(${at})));`,
  "loop over rows": (dir) =>
    `for (const { dir, name } of [{ dir: "${dir}", name: id }, { dir: "x", name: "y" }]) await fetch(${at});`,
  "choice of folders": (dir) =>
    `const dir = id ? "${dir}" : "x"; const name = id; await fetch(${at});`,
  method: (dir) =>
    `const api = { read(dir, name) { return fetch(${at}); } }; await api.read("${dir}", id);`,
  class: (dir) =>
    `class Api { read(dir, name) { return fetch(${at}); } } await new Api().read("${dir}", id);`,
  curried: (dir) =>
    `const from = (dir) => (name) => fetch(${at}); const read = from("${dir}"); await read(id);`,
};

const script = '<script type="module" src={`/_vf_modules/${dir}/${name}.js`} />';
/** The one page whose files are public, because its address holds the folder. */
const PUBLIC = "folder in the address";
/** Samples of page code. */
const PAGE_CODE: Record<string, (dir: string) => string> = {
  [PUBLIC]: (dir) =>
    `export const View = ({ id }) => <i onClick={() => fetch(\`/_vf_modules/${dir}/\${id}.js\`)}>x</i>;`,
  "name from a prop": (dir) =>
    `const Load = ({ dir, name }) => ${script}; export const View = ({ id }) => <Load dir="${dir}" name={id} />;`,
  "no name": (dir) =>
    `const Load = ({ dir, name }) => name ? ${script} : null; export const View = () => <><Load dir="${dir}" /><Load dir="x" name="y" /></>;`,
  "replaced method": (dir) =>
    `const api = { url: (dir, name) => ${at} }; api["url"] = () => "/none.js"; export const View = ({ id }) => <script type="module" src={api.url("${dir}", id)} />;`,
};

type Router = "app" | "pages";
interface Site {
  files: Record<string, string>;
  /** What each folder stands for. */
  cases: Record<string, string>;
}

function siteOf(router: Router, root: string): Site {
  const site: Site = { files: {}, cases: {} };
  const add = (kind: string, path: (slug: string) => string, code: (dir: string) => string) => {
    const slug = `case${Object.keys(site.cases).length}`;
    const dir = `lib/${slug}`;
    site.cases[dir] = kind;
    site.files[`${dir}/value.ts`] = `export const value = "SERVER_${slug}_TEXT";`;
    site.files[`${root}${path(slug)}`] = code(dir);
  };
  const view = "export default function Page() { return <p>page</p>; }";
  if (router === "app") {
    site.files[`${root}app/layout.tsx`] =
      "export default ({ children }) => <html><body>{children}</body></html>;";
    site.files[`${root}app/page.tsx`] = view;
  } else site.files[`${root}pages/index.tsx`] = view;

  for (const [name, code] of Object.entries(SERVER_CODE)) {
    if (router === "app") {
      add(
        `page, ${name}`,
        (slug) => `app/${slug}/page.tsx`,
        (dir) => `export default async function Page({ id }) { ${code(dir)} return <p>page</p>; }`,
      );
      add(
        `metadata, ${name}`,
        (slug) => `app/${slug}/page.tsx`,
        (dir) =>
          `export async function generateMetadata({ id }) { ${
            code(dir)
          } return { title: "x" }; }\n${view}`,
      );
      add(
        `route, ${name}`,
        (slug) => `app/api/${slug}/route.ts`,
        (dir) => `export async function GET({ id }) { ${code(dir)} return new Response("x"); }`,
      );
    } else {
      add(
        `data, ${name}`,
        (slug) => `pages/${slug}.tsx`,
        (dir) =>
          `export async function getServerData({ id }) { ${
            code(dir)
          } return { props: {} }; }\n${view}`,
      );
      add(
        `paths, ${name}`,
        (slug) => `pages/${slug}/[id].tsx`,
        (dir) =>
          `export async function getStaticPaths(id) { ${
            code(dir)
          } return { paths: [], fallback: true }; }\n${view}`,
      );
      add(
        `route, ${name}`,
        (slug) => `pages/api/${slug}.ts`,
        (dir) =>
          `export default async function handler({ id }) { ${
            code(dir)
          } return new Response("x"); }`,
      );
    }
  }
  for (const [name, code] of Object.entries(PAGE_CODE)) {
    const path = (slug: string) => router === "app" ? `app/${slug}/page.tsx` : `pages/${slug}.tsx`;
    add(
      `browser, ${name}`,
      path,
      (dir) => `${router === "app" ? '"use client";\n' : ""}${code(dir)}\nexport default View;`,
    );
  }
  return site;
}

describe("a published site with files that only the server reads", () => {
  beforeAll(registerBuildExtensions);

  for (const router of ["pages", "app"] as const) {
    for (const root of ["", "src/"]) {
      it(`keeps them on the server (${root}${router})`, async () => {
        const { files, cases } = siteOf(router, root);
        const directories = root ? { [router]: `${root}${router}` } : undefined;
        const config = { router, directories, experimental: { rsc: true } };
        const release = await buildRelease({ config, files });
        const site = { name: "server-code", router, environment: "production" as const, files };
        /** What the folders of the files in these texts stand for. */
        const kinds = (texts: string[]) => [
          ...new Set(
            texts.flatMap((text) => [...text.matchAll(/SERVER_(\w+?)_TEXT/g)])
              .map(([, slug]) => cases[`lib/${slug}`]!),
          ),
        ];
        const expected = [`browser, ${PUBLIC}`];
        try {
          assertEquals(kinds(release.uploads), expected, "files in the release");
          await withStoredSite({ ...site, directories, release }, async (request) => {
            const served: string[] = [];
            for (const [dir, kind] of Object.entries(cases)) {
              const response = await request(`/_vf_modules/${dir}/value.js`);
              const text = await response.text();
              if (response.ok) assertEquals(kinds([text]), [kind]);
              if (response.ok || kinds([text]).length > 0) served.push(kind);
            }
            assertEquals(served, expected, "files that visitors can open");
            assertEquals((await request("/")).status, 200);
          });
        } finally {
          await release.dispose();
        }
      });
    }
  }
});
