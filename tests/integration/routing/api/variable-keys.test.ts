// @veryfront-test runtime-guarded-deno
import "#veryfront/schemas/_test-setup.ts";
import { assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { join } from "#veryfront/compat/path";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import {
  __clearTranspiledModuleSourceCacheForTests,
  loadHandlerModule,
  prepareComponentModule,
  prepareDataModule,
  prepareHandlerModule,
  prepareRenderModule,
} from "#veryfront/routing/api/module-loader/loader.ts";

const OWN_PROCESS = {
  WORKER_ISOLATION_PROCESS: "1",
  WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/env",
};
const REFUSED = "with a key Veryfront cannot resolve";
const NOT_CHECKABLE = "cannot be checked against the remote import allow-list";
const projectDir = "/virtual/variable-keys";

type Files = Record<string, string>;

function project(files: Files) {
  __clearTranspiledModuleSourceCacheForTests();
  const adapter = createMockAdapter();
  for (const [path, source] of Object.entries(files)) {
    adapter.fs.files.set(join(projectDir, path), source);
  }
  // A hosted project names its source, so its builds are kept.
  Object.assign(adapter.fs, {
    getSourceSnapshotIdentity: () => Promise.resolve("release:one"),
    getSourceSnapshotFingerprint: () => Promise.resolve("fingerprint"),
  });
  return adapter;
}

type Adapter = ReturnType<typeof project>;
const options = (adapter: Adapter, path: string) => ({
  projectDir,
  modulePath: join(projectDir, path),
  adapter,
  config: undefined,
});

const TEXTS = `export const texts = { de: { hello: "Hallo" }, en: { hello: "Hello" } };
export const text = (lang: "de" | "en", key: "hello") => texts[lang][key];`;
const page = (body: string, head = "") =>
  `${head}
export async function getServerData() { return { props: { value: value("de", "hello") } }; }
export default function Page() { return <p>{value("de", "hello")}</p>; }
${body}`;

const CASES: Array<{ name: string; body: string; head?: string; files?: Files }> = [
  {
    name: "a nested table in the same file",
    body: `const texts = { de: { hello: "Hallo" } };
function value(lang: string, key: string) { return texts[lang][key]; }`,
  },
  {
    name: "an imported table",
    head: `import { texts } from "@/lib/texts";`,
    body: `function value(lang: string, key: string) { return texts[lang][key]; }`,
    files: { "lib/texts.ts": TEXTS },
  },
  {
    name: "an imported helper with a table of its own",
    head: `import { text as value } from "@/lib/texts";`,
    body: "",
    files: { "lib/texts.ts": TEXTS },
  },
  {
    name: "a list passed as a parameter",
    body: `const at = (list: string[], index: number) => list[index];
function value(_lang: string, _key: string) { return at(["one"], 0); }`,
  },
];

const KINDS = [
  { kind: "data", pages: true, prepare: prepareDataModule },
  { kind: "render", pages: true, prepare: prepareRenderModule },
  { kind: "component", pages: true, prepare: prepareComponentModule },
  { kind: "route", pages: false, prepare: prepareHandlerModule },
] as const;

const routeOf = (source: string) =>
  source.replace(/export async function getServerData[^\n]*\n/, "")
    .replace(
      /export default function Page[^\n]*\n/,
      `export function GET() { return new Response(value("de", "hello")); }\n`,
    );

describe("integration/routing/api variable keys", () => {
  for (const { name, body, head, files } of CASES) {
    for (const { kind, pages, prepare } of KINDS) {
      const source = page(body, head);
      const paths = pages
        ? { "App Router": "app/about/page.tsx", "Pages Router": "pages/about.tsx" }
        : { "App Router": "app/api/text/route.ts", "Pages Router": "pages/api/text.ts" };
      for (const [router, path] of Object.entries(paths)) {
        const project_ = () => project({ [path]: pages ? source : routeOf(source), ...files });

        it(`reads ${name} in a ${kind} module of the ${router} for the project's process`, () =>
          withEnv(OWN_PROCESS, async () => {
            await prepare(options(project_(), path));
          }));

        it(`refuses ${name} in a ${kind} module of the ${router} for the server's process`, () =>
          withEnv({ ...OWN_PROCESS, WORKER_ISOLATION_PROCESS: "0" }, async () => {
            const error = await assertRejects(() =>
              Promise.resolve(prepare(options(project_(), path)))
            ) as Error;
            assertStringIncludes(error.message, REFUSED);
          }));
      }
    }
  }

  const ROUTE = "app/api/text/route.ts";
  const route = routeOf(page(CASES[1]!.body, CASES[1]!.head));
  const files = { [ROUTE]: route, "lib/texts.ts": TEXTS };
  const load = (adapter: Adapter) =>
    loadHandlerModule({ ...options(adapter, ROUTE), allowHostProjectCodeExecution: true });

  it("keeps the check for a module the server loads itself", () =>
    withEnv(OWN_PROCESS, async () => {
      await assertRejects(() => load(project(files)), Error, REFUSED);
    }));

  it("never gives a build for the project's process to the server's process", async () => {
    const adapter = project(files);
    await withEnv(OWN_PROCESS, () => prepareHandlerModule(options(adapter, ROUTE)));
    await withEnv(OWN_PROCESS, () => assertRejects(() => load(adapter), Error, REFUSED));
    for (
      const setting of [
        { ...OWN_PROCESS, WORKER_ISOLATION_PROCESS: "0" },
        { ...OWN_PROCESS, WORKER_ISOLATION_PROCESS_LAUNCHER: "" },
        { ...OWN_PROCESS, WORKER_ISOLATION_PROCESS_LAUNCHER: "relative/launcher" },
      ]
    ) {
      await withEnv(
        setting,
        () => assertRejects(() => prepareHandlerModule(options(adapter, ROUTE)), Error, REFUSED),
      );
    }
    await withEnv(OWN_PROCESS, () => prepareHandlerModule(options(adapter, ROUTE)));
  });

  it("keeps the check for a remote module", () =>
    withEnv(OWN_PROCESS, async () => {
      const adapter = project({
        [ROUTE]: `import { pick } from "https://modules.example.com/pick.js";
export function GET() { return new Response(pick({ a: "b" }, "a")); }`,
      });
      await withMockFetch(
        () =>
          Promise.resolve(
            new Response(`export const pick = (table, key) => table[key];`, {
              headers: { "content-type": "text/javascript" },
            }),
          ),
        async () => {
          await assertRejects(
            () =>
              prepareHandlerModule({
                ...options(adapter, ROUTE),
                config: { security: { remoteHosts: ["https://modules.example.com"] } } as never,
              }),
            Error,
            REFUSED,
          );
        },
      );
    }));

  for (
    const [name, source] of Object.entries({
      "text run as code": `eval("1");`,
      "a function made from text": `new Function("return 1")();`,
      "a literal constructor read": `((value) => value.constructor)(() => 1);`,
      "a variable key on a runtime global": `((key) => Deno[key])("env");`,
      "a variable key on a member of the global object": `((key) => globalThis.Deno[key])("env");`,
      "a variable key next to text run as code":
        `((table, key) => table[key])({}, "a"); eval("1");`,
      "a module that evaluates code": `import "node:vm";`,
    })
  ) {
    it(`still refuses ${name} for the project's process`, () =>
      withEnv(OWN_PROCESS, async () => {
        const adapter = project({
          [ROUTE]: `${source}\nexport function GET() { return new Response("ok"); }`,
        });
        await assertRejects(
          () => prepareHandlerModule(options(adapter, ROUTE)),
          Error,
          NOT_CHECKABLE,
        );
      }));
  }
});
