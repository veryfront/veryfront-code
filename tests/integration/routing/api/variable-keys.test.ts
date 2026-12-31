// @veryfront-test runtime-guarded-deno
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv, withTempDir } from "#veryfront/testing/deno-compat.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { join } from "#veryfront/compat/path";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { __setCompiledServerForTests } from "#veryfront/security/project-execution.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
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
  beforeEach(() => __setCompiledServerForTests(true));
  afterEach(() => __setCompiledServerForTests(undefined));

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

  it("keeps the check in a server that runs from source", () =>
    withEnv(OWN_PROCESS, async () => {
      const adapter = project({
        [ROUTE]: `const read = (table, key) => table[key];
export function GET() { return new Response(read({ a: "b" }, "a")); }`,
      });
      __setCompiledServerForTests(undefined);
      await assertRejects(() => prepareHandlerModule(options(adapter, ROUTE)), Error, REFUSED);
      __setCompiledServerForTests(true);
      assertEquals(
        (await prepareHandlerModule(options(adapter, ROUTE))).runsIn,
        "project-process",
      );
    }));

  it("keeps the check for an installed package, also behind a link", async () => {
    await withTempDir(async (directory) => {
      const root = await Deno.realPath(directory);
      const write = async (path: string, source: string) => {
        await Deno.mkdir(join(root, path, ".."), { recursive: true });
        await Deno.writeTextFile(join(root, path), source);
      };
      const helper = "export const pick = (table: any, key: string) => table[key];";
      await write("node_modules/picker/index.ts", helper);
      await write("lib/own.ts", helper);
      await Deno.symlink(join(root, "node_modules/picker/index.ts"), join(root, "lib/linked.ts"));
      await Deno.symlink(join(root, "node_modules/picker"), join(root, "lib/folder"));
      const prepare = async (specifier: string) => {
        __clearTranspiledModuleSourceCacheForTests();
        await write(
          ROUTE,
          `import { pick } from "${specifier}";
export function GET() { return new Response(pick({ a: "b" }, "a")); }`,
        );
        await prepareHandlerModule({
          projectDir: root,
          modulePath: join(root, ROUTE),
          adapter: denoAdapter,
          config: undefined,
        });
      };
      await withEnv(OWN_PROCESS, async () => {
        await prepare("../../../lib/own.ts");
        for (
          const specifier of [
            "../../../lib/linked.ts",
            "../../../lib/folder/index.ts",
            "../../../node_modules/picker/index.ts",
          ]
        ) {
          await assertRejects(() => prepare(specifier), Error, REFUSED);
        }
      });
    });
  });

  it("says where a file destructures with a variable key, and what to write", async () => {
    const adapter = () =>
      project({
        "app/about/page.tsx": `import { List } from "../../components/List.tsx";
export async function getServerData() { return { props: {} }; }
export default function Page() { return <List />; }`,
        "components/List.tsx": `"use client";
import { useState } from "react";
const texts = { a: "A" };
export function List() {
  const [items, setItems] = useState<Record<string, number>>({ a: 1 });
  const text = (prev: typeof texts, key: "a") => prev[key];
  const remove = (id: string) =>
    setItems((prev) => {
      const { [id]: removed, ...rest } = prev;
      return rest;
    });
  return <button onClick={() => remove("a")}>{text(texts, "a")}</button>;
}`,
      });
    for (const prepare of [prepareDataModule, prepareRenderModule]) {
      const refusal = async () =>
        (await assertRejects(() =>
          Promise.resolve(prepare(options(adapter(), "app/about/page.tsx")))
        ) as Error).message;
      const own = await withEnv(OWN_PROCESS, refusal);
      assertStringIncludes(own, "components/List.tsx:9:15 destructures with a key");
      assertStringIncludes(own, "such as items[id]");
      assertEquals(own.includes("removed"), false);
      const shared = await withEnv({ ...OWN_PROCESS, WORKER_ISOLATION_PROCESS: "0" }, refusal);
      // Such a read is refused there too, so the message does not suggest one.
      assertStringIncludes(shared, "components/List.tsx:6:");
      assertEquals(shared.includes("items[id]"), false);
    }
  });

  it("says where a file destructures with a variable key when it reads none", async () => {
    const adapter = () =>
      project({
        [ROUTE]: `const read = (o, k) => {
  const { [k]: value } = o;
  return value;
};
export function GET() { return new Response(read({ a: "b" }, "a")); }`,
      });
    const refusal = async () =>
      (await assertRejects(() => prepareHandlerModule(options(adapter(), ROUTE))) as Error).message;
    const own = await withEnv(OWN_PROCESS, refusal);
    assertStringIncludes(own, `${ROUTE}:2:11 destructures with a key`);
    assertStringIncludes(own, "such as items[id]");
    const shared = await withEnv({ ...OWN_PROCESS, WORKER_ISOLATION_PROCESS: "0" }, refusal);
    assertStringIncludes(shared, `${ROUTE}:2:11 destructures with a key`);
    assertStringIncludes(shared, "Use a Map");
  });

  it("does not suggest a read of a runtime global, which is refused too", () =>
    withEnv(OWN_PROCESS, async () => {
      for (const source of ["Deno", "globalThis", "globalThis.Deno"]) {
        const adapter = project({
          [ROUTE]: `((k) => { const { [k]: v } = ${source}; })("env");
export function GET() { return new Response("ok"); }`,
        });
        const error = await assertRejects(() =>
          prepareHandlerModule(options(adapter, ROUTE))
        ) as Error;
        assertStringIncludes(error.message, `${ROUTE}:1:19 destructures with a key`);
        assertStringIncludes(error.message, "Use a Map");
        assertEquals(error.message.includes("items[id]"), false);
      }
    }));

  it("marks a build for the project's process, and no other", async () => {
    const adapter = project({ [ROUTE]: `export function GET() { return new Response("ok"); }` });
    const mark = async () => (await prepareHandlerModule(options(adapter, ROUTE))).runsIn;
    assertEquals(await withEnv(OWN_PROCESS, mark), "project-process");
    assertEquals(await withEnv({ ...OWN_PROCESS, WORKER_ISOLATION_PROCESS: "0" }, mark), undefined);
    assertEquals(await withEnv(OWN_PROCESS, mark), "project-process");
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
