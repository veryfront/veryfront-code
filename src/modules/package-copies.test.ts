import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it as test } from "#veryfront/testing/bdd.ts";
import { makeTempDir, mkdir, writeFile, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { cacheNamespaceSegment } from "#veryfront/utils/hash-utils.ts";
import {
  getHttpBundleCacheDir,
  getMdxEsmCacheDir,
  runWithCacheDir,
} from "#veryfront/utils/cache-dir.ts";
import { embedSourceUrl } from "#veryfront/transforms/esm/source-url-embed.ts";
import { fromFileUrl, toFileUrl } from "#veryfront/compat/path/index.ts";
import { isMissingModuleError } from "#veryfront/rendering/orchestrator/module-loader/index.ts";
import nodeModule from "node:module";
import { setPackageCopy } from "./package-copies.ts";

const cacheDir = `${await makeTempDir()}/ca~che [x]^|`;
const id = crypto.randomUUID();
let files = 0;

/** A package file from `source`, and a page module of each project that loads it. */
async function writePackage(source: string | undefined, extra?: "url"): Promise<string> {
  const name = `http-${id.replaceAll("-", "")}${files++}.mjs`;
  const code = `export const state = {};${extra ? "export const url = import.meta.url;" : ""}`;
  await mkdir(getHttpBundleCacheDir(), { recursive: true });
  await writeTextFile(
    `${getHttpBundleCacheDir()}/${name}`,
    source ? embedSourceUrl(code, source) : code,
  );
  return `file://${getHttpBundleCacheDir()}/${name}`;
}

async function load(
  project: string,
  address: string,
  release = "release-1",
): Promise<{ state: object; url?: string }> {
  const folder = `${getMdxEsmCacheDir()}/${project}/${release}`;
  await mkdir(folder, { recursive: true });
  const file = `${folder}/${files++}.mjs`;
  await writeTextFile(file, `export * from ${JSON.stringify(address)};`);
  return await import(toFileUrl(file).href);
}

/** Imports `address` at run time, in a page module of `project`. */
async function loadLate(project: string, address: string) {
  const file = `${getMdxEsmCacheDir()}/${project}/release-1/${files++}.mjs`;
  await mkdir(file.replace(/[^/]*$/, ""), { recursive: true });
  await writeTextFile(file, "export const load = (address) => import(address);");
  return await (await import(toFileUrl(file).href)).load(address);
}

describe("modules/package-copies", () => {
  const [first, second, stranger] = ["first", "second", "stranger"].map((name) => `${name}-${id}`);
  // The hooks choose their folders once, so all cases use one that needs escaping.
  const it = (name: string, run: () => Promise<void>) =>
    test(name, () => runWithCacheDir(cacheDir, run));
  const start = () => {
    setPackageCopy(first!, "release-1", `${first}`);
    setPackageCopy(second!, "release-1", `${second}`);
  };

  it("installs the hooks later when that failed at first", async () => {
    const runtime = nodeModule as { registerHooks?: unknown };
    const { registerHooks } = runtime;
    const failed = () => {
      throw new Error("no hooks now");
    };
    runtime.registerHooks = failed;
    try {
      for (let visit = 0; visit < 2; visit++) assertThrows(start, Error, "no hooks now");
    } finally {
      runtime.registerHooks = registerHooks;
    }
    start();
    const address = await writePackage("https://esm.sh/example@0.1.0/index.mjs");
    assertNotEquals((await load(first!, address)).state, undefined);
    assertEquals(
      (await load(first!, address)).state === (await load(second!, address)).state,
      false,
    );
  });

  it("gives each project its own copy and uses it again", async () => {
    start();
    // A package, and a file that a project imports from another server.
    for (
      const source of [
        "https://esm.sh/example@1.0.0/index.mjs",
        "https://example.com/a.js",
        "https://example.com/react/settings.js",
      ]
    ) {
      const address = await writePackage(source);
      const own = await load(first!, address);
      assertEquals((await load(first!, address)).state === own.state, true, source);
      assertEquals((await load(second!, address)).state === own.state, false, source);
    }
  });

  it("shares React", async () => {
    start();
    for (const path of ["react@19.2.4", "v135/react-dom@19.2.4/es2022/server.mjs", "scheduler"]) {
      const address = await writePackage(`https://esm.sh/${path}`);
      const [a, b] = [await load(first!, address), await load(second!, address)];
      assertEquals(a.state === b.state, true, path);
    }
    const other = await writePackage("https://esm.sh/react-router@7.0.0/index.mjs");
    assertEquals(
      (await load(first!, other)).state === (await load(second!, other)).state,
      false,
    );
  });

  it("keeps projects apart whatever their names are", async () => {
    const address = await writePackage("https://esm.sh/example@4.0.0/index.mjs");
    const states = new Set<object>();
    const projects = ["framework", "a~b", "a/b", "a%2Fb", "a b", "[a]^|", "ä", "a".repeat(150)];
    for (const project of projects) {
      setPackageCopy(project, "release-1", `names ${project}`);
      for (const encode of [encodeURIComponent, cacheNamespaceSegment]) {
        states.add((await load(encode(project), address, encode("release-1"))).state);
      }
    }
    assertEquals(states.size, projects.length);
  });

  it("finds a package whichever way its address is escaped", async () => {
    start();
    const address = await writePackage("https://esm.sh/example@5.0.0/index.mjs");
    const own = await load(first!, address);
    const escaped = address.replace("/veryfront-http", "/%76eryfront-http");
    assertEquals((await load(first!, escaped)).state === own.state, true);
    assertEquals((await load(second!, escaped)).state === own.state, false);
    const { url } = await load(first!, await writePackage("https://esm.sh/other@1/x.mjs", "url"));
    const named = new URL(url!.replace(/http-[^/]*$/, "other.mjs"));
    await writeTextFile(fromFileUrl(named), "export const state = {};");
    await assertRejects(() => load(first!, named.href), Error, "unexpected address");
  });

  it("gives each project its own copy of a module that it imports by its address", async () => {
    start();
    const code = "export const state = { text: 'a%20b' };";
    for (
      const address of [
        `data:text/javascript,${code}// ${id}`,
        `data:text/javascript,${code}#${id}`,
        `data:text/javascript;base64,${btoa(`${code}// ${id}`)}`,
        `data:application/typescript,${code} type Id = "${id}";`,
      ]
    ) {
      const own = await load(first!, address);
      assertMatch(JSON.stringify(own.state), /a(?: |%20)b/);
      assertEquals((await load(first!, address)).state === own.state, true);
      assertEquals((await load(second!, address)).state === own.state, false);
    }
  });

  it("gives each project its own copy of a file from another server", async () => {
    start();
    const asked: string[] = [];
    const server = Deno.serve({ port: 0, onListen: () => {} }, ({ url }) => {
      const { pathname } = new URL(url);
      asked.push(pathname);
      const code = pathname === "/a.js"
        ? 'export * from "./b.js"; export const late = () => import("./c.js");'
        : "export const state = {};";
      return new Response(code, { headers: { "content-type": "text/javascript" } });
    });
    try {
      const address = `http://localhost:${server.addr.port}/a.js#part`;
      const open = async (project: string) => {
        const module = await loadLate(project, address);
        return [module.state, (await module.late()).state];
      };
      const states = [...await open(first!), ...await open(second!), ...await open(first!)];
      assertEquals(new Set(states).size, 4);
      assertEquals([...new Set(asked)].sort(), ["/a.js", "/b.js", "/c.js"]);
      await assertRejects(() => loadLate(stranger!, address), Error, "no known project");
    } finally {
      await server.shutdown();
    }
  });

  it("doesn't change how other files load", async () => {
    start();
    const folder = `${getMdxEsmCacheDir()}/${first}/release-1`;
    await mkdir(folder, { recursive: true });
    await writeTextFile(`${folder}/data.json`, '{ "size": 7 }');
    const require = nodeModule.createRequire(toFileUrl(`${folder}/x.js`));
    assertEquals(require("./data.json"), { size: 7 });
    // An empty module: the magic number and the version.
    await writeFile(`${folder}/empty.wasm`, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    assertEquals(Object.keys(await import(toFileUrl(`${folder}/empty.wasm`).href)), []);
  });

  it("names a package that projects share, once", async () => {
    start();
    const { warn } = console;
    const lines: string[] = [];
    console.warn = (...parts: unknown[]) => void lines.push(parts.map(String).join(" "));
    try {
      for (const project of [first!, second!]) await load(project, "npm:yaml@2.9.0");
    } finally {
      console.warn = warn;
    }
    const named = lines.filter((line) => line.includes("shared by all projects"));
    assertEquals(named.length, 1, lines.join("\n"));
    assertMatch(named[0]!, /yaml/);
    assertEquals(named[0]!.includes(id), false);
  });

  it("refuses a package for a module of no known project", async () => {
    start();
    const address = await writePackage("https://esm.sh/example@2.0.0/index.mjs");
    await assertRejects(() => load(stranger!, address), Error, "no known project");
  });

  it("refuses a package file that doesn't say where it comes from", async () => {
    start();
    const address = await writePackage(undefined);
    await assertRejects(() => load(first!, address), Error, "where it comes from");
  });

  it("gives a module its own copy, whichever one it names", async () => {
    start();
    const address = await writePackage("https://esm.sh/example@3.0.0/index.mjs", "url");
    const own = await load(first!, address);
    assertNotEquals(own.url, address);
    const named = await load(second!, own.url!);
    assertNotEquals(named.url, own.url);
    assertEquals(named.state === own.state, false);
    assertEquals((await load(first!, named.url!)).state === own.state, true);
  });

  it("reports a missing package file as a missing module", async () => {
    start();
    const missing = `file://${getHttpBundleCacheDir()}/http-${"0".repeat(64)}.mjs`;
    const error = await load(first!, missing).catch((error: Error) => error) as Error;
    assertEquals(isMissingModuleError(error), true);
    assertMatch(error.message, /veryfront-http-bundle\/http-0{64}\.mjs/);
  });
});
