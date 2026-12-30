import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { mkdir, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { getHttpBundleCacheDir, getMdxEsmCacheDir } from "#veryfront/utils/cache-dir.ts";
import { embedSourceUrl } from "#veryfront/transforms/esm/source-url-embed.ts";
import { isMissingModuleError } from "#veryfront/rendering/orchestrator/module-loader/index.ts";
import { setPackageCopy } from "./package-copies.ts";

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

async function load(project: string, address: string): Promise<{ state: object; url?: string }> {
  const folder = `${getMdxEsmCacheDir()}/${project}/release-1`;
  await mkdir(folder, { recursive: true });
  const file = `${folder}/${files++}.mjs`;
  await writeTextFile(file, `export * from ${JSON.stringify(address)};`);
  return await import(`file://${file}`);
}

describe("modules/package-copies", () => {
  const [first, second, stranger] = ["first", "second", "stranger"].map((name) => `${name}-${id}`);
  const start = () => {
    setPackageCopy(first!, "release-1", `${first}`);
    setPackageCopy(second!, "release-1", `${second}`);
  };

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
    const unknown = own.url!.replace(/copy-[^/]+/, "copy-unknown");
    assertEquals((await load(first!, unknown)).state === own.state, true);
  });

  it("reports a missing package file as a missing module", async () => {
    start();
    const missing = `file://${getHttpBundleCacheDir()}/http-${"0".repeat(64)}.mjs`;
    const error = await load(first!, missing).catch((error: Error) => error) as Error;
    assertEquals(isMissingModuleError(error), true);
    assertMatch(error.message, /veryfront-http-bundle\/http-0{64}\.mjs/);
  });
});
