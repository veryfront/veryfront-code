import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it as test } from "#veryfront/testing/bdd.ts";
import {
  makeTempDir,
  mkdir,
  remove,
  writeFile,
  writeTextFile,
} from "#veryfront/testing/deno-compat.ts";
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
import { buildTmpDirPath } from "#veryfront/modules/react-loader/ssr-module-loader/tmp-paths.ts";
import {
  getOwnModuleFolder,
  localScriptAddress,
  setPackageCopy,
} from "#veryfront/modules/package-copies.ts";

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
    // The last two have the folder names of `p` in the component loader.
    const projects = ["framework", "a~b", "a/b", "a%2Fb", "a b", "[a]^|", "ä", "a".repeat(150)];
    projects.push("p", cacheNamespaceSegment("p"));
    const release = (project: string) => project === "id-p" ? "id-release-1" : "release-1";
    for (const project of projects) setPackageCopy(project, release(project), `names ${project}`);
    for (const project of projects) {
      const folder = encodeURIComponent(project);
      states.add((await load(folder, address, release(project))).state);
      const own = buildTmpDirPath("", project, release(project)).split("/").filter(Boolean);
      states.add((await load(own.slice(0, 2).join("/"), address, own[2])).state);
    }
    assertEquals(states.size, projects.length);
    await assertRejects(() => load("framework", address, "other"), Error, "no known project");
  });

  it("finds a package whichever way its address is escaped", async () => {
    start();
    const address = await writePackage("https://esm.sh/example@5.0.0/index.mjs");
    const own = await load(first!, address);
    for (
      const escaped of [
        address.replace("/veryfront-http", "/%76eryfront-http"),
        address.replace("/http-", "%2Fhttp-"),
        `${address.replace("/veryfront-http", "%2fveryfront-http")}?v=1`,
      ]
    ) {
      assertEquals((await load(first!, escaped)).state === own.state, true, escaped);
      assertEquals((await load(second!, escaped)).state === own.state, false, escaped);
    }
    const { url } = await load(first!, await writePackage("https://esm.sh/other@1/x.mjs", "url"));
    const named = new URL(url!.replace(/http-[^/]*$/, "other.mjs"));
    await writeTextFile(fromFileUrl(named), "export const state = {};");
    await assertRejects(() => load(first!, named.href), Error, "unexpected address");
  });

  it("gives each project its own copy of a module that it imports by its address", async () => {
    start();
    const code = "export const state = { text: 'a%20b' };";
    const encoded = btoa(`${code}// ${id}`);
    for (
      const address of [
        `data:text/javascript,${code}// ${id}`,
        `data:text/javascript,${code}#${id}`,
        `data:text/javascript;base64,${encoded}`,
        `data:text/javascript;name=x.json;BASE64,${encoded}`,
        `data:application/typescript,${code} type Id = "${id}";`,
        `data:video/mp2t,${code} type Id = "${id}";`,
      ]
    ) {
      const own = await load(first!, address);
      assertMatch(JSON.stringify(own.state), /a(?: |%20)b/);
      assertEquals((await load(first!, address)).state === own.state, true);
      assertEquals((await load(second!, address)).state === own.state, false);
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
    const file = `${folder}/source.mjs`;
    await writeTextFile(file, 'import source wasm from "./empty.wasm"; export { wasm };');
    assertEquals((await import(toFileUrl(file).href)).wasm instanceof WebAssembly.Module, true);
  });

  it("keeps the bytes of a module that isn't text", async () => {
    start();
    // An empty module with a custom section that holds the byte 255.
    const bytes = [0, 97, 115, 109, 1, 0, 0, 0, 0, 3, 1, 120, 255];
    const code = bytes.map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
    const file = `${getMdxEsmCacheDir()}/${first}/release-1/wasm.mjs`;
    await mkdir(file.replace(/[^/]*$/, ""), { recursive: true });
    await writeTextFile(
      file,
      `import * as own from "data:application/wasm,${code}"; export { own };`,
    );
    assertEquals(Object.keys((await import(toFileUrl(file).href)).own), []);
  });

  it("refuses modules by address in a file that a page wrote itself", async () => {
    start();
    const file = `${await makeTempDir()}/own.mjs`;
    await writeTextFile(
      file,
      `export * from "data:text/javascript,export const state = {};//${id}";`,
    );
    await assertRejects(() => load(first!, toFileUrl(file).href), Error, "no known project");
  });

  it("keeps an unknown owner through a file in a registry cache path", async () => {
    start();
    const root = await makeTempDir();
    const dir = "npm/registry.npmjs.org/example/1.2.3";
    await mkdir(`${root}/${dir}`, { recursive: true });
    await writeTextFile(
      `${root}/${dir}/index.mjs`,
      `export * from "data:text/javascript,export const state = {};//${id}";`,
    );
    const file = `${root}/helper.mjs`;
    await writeTextFile(file, `export * from "./${dir}/index.mjs";`);
    await assertRejects(() => load(first!, toFileUrl(file).href), Error, "no known project");
  });

  it("does not mistake a query string for a server package path", async () => {
    start();
    const file = `${await makeTempDir()}/helper.mjs`;
    await writeTextFile(
      file,
      `export * from "data:text/javascript,export const state = {};//${id}";`,
    );
    const url = `${toFileUrl(file).href}?from=/node_modules/example/index.mjs`;
    await assertRejects(() => load(first!, url), Error, "no known project");
  });

  it("refuses imports by address in a native page helper outside the project", async () => {
    start();
    const root = await makeTempDir();
    const project = `${root}/project`;
    await mkdir(project, { recursive: true });
    await writeTextFile(
      `${root}/shared.mjs`,
      `export * from "data:text/javascript,export const state = {};//${id}";`,
    );
    const file = `${project}/page.mjs`;
    await writeTextFile(file, 'export * from "../shared.mjs";');
    const folder = getOwnModuleFolder(first!, "release-1");
    const page = localScriptAddress(toFileUrl(file).href, project, folder);
    await assertRejects(() => import(page), Error, "no known project");
  });

  async function sharedWarning(address: string): Promise<string> {
    start();
    const { warn } = console;
    const lines: string[] = [];
    console.warn = (...parts: unknown[]) => void lines.push(parts.map(String).join(" "));
    try {
      for (const project of [first!, second!]) await load(project, address);
    } finally {
      console.warn = warn;
    }
    const named = lines.filter((line) => line.includes("shared by all projects"));
    assertEquals(named.length, 1, lines.join("\n"));
    return named[0]!;
  }

  it("names a shared server package in the Deno npm cache without its version or path", async () => {
    const dir = `${await makeTempDir()}/npm/registry.npmjs.org/@example/shared/2.0.0`;
    await mkdir(dir, { recursive: true });
    const file = `${dir}/index.mjs`;
    await writeTextFile(file, "export const state = {};");
    const warning = await sharedWarning(toFileUrl(file).href);
    assertMatch(warning, /@example\/shared/);
    assertEquals(warning.includes("2.0.0"), false);
    assertEquals(warning.includes(dir), false);
  });

  it("names a package that projects share, once", async () => {
    const warning = await sharedWarning("npm:yaml@2.9.0");
    assertMatch(warning, /yaml/);
    assertEquals(warning.includes(id), false);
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

    const data = await load(
      first!,
      `data:text/javascript,export const url = import.meta.url;//${id}`,
    );
    assertMatch(data.url!, /^file:/);
    await assertRejects(() => load(second!, data.url!), Error, "another project's packages");
  });

  it("refuses a copy's folder that leads elsewhere", async () => {
    const start = () => setPackageCopy("elsewhere", "release-1", `elsewhere ${id}`);
    start();
    const own = await load("elsewhere", await writePackage("https://esm.sh/x@1/x.mjs", "url"));
    const link = fromFileUrl(new URL(own.url!.replace(/\/http-[^/]*$/, "")));
    await remove(link);
    await mkdir(link, { recursive: true });
    assertThrows(start, Error, "doesn't lead to the packages");
    await remove(link);
    start();
  });

  it("restores a copy's folder for an import after the cache was cleared", async () => {
    start();
    const address = await writePackage("https://esm.sh/late@1/x.mjs", "url");
    const own = await load(first!, address);
    const link = fromFileUrl(new URL(own.url!.replace(/\/http-[^/]*$/, "")));
    const other = await writePackage("https://esm.sh/late@2/x.mjs");
    await remove(link);
    assertNotEquals((await load(first!, other)).state, undefined);
  });

  it("refuses a second cache folder in one process", async () => {
    start();
    const folder = await makeTempDir();
    runWithCacheDir(folder, () => assertThrows(start, Error, "one cache folder per process"));
  });

  it("reports a missing package file as a missing module", async () => {
    start();
    const missing = `file://${getHttpBundleCacheDir()}/http-${"0".repeat(64)}.mjs`;
    const error = await load(first!, missing).catch((error: Error) => error) as Error;
    assertEquals(isMissingModuleError(error), true);
    assertMatch(error.message, /veryfront-http-bundle\/http-0{64}\.mjs/);
  });
});
