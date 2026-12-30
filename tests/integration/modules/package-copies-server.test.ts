import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it as test } from "#veryfront/testing/bdd.ts";
import { makeTempDir, mkdir, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { toFileUrl } from "#veryfront/compat/path/index.ts";
import { setPackageCopy } from "#veryfront/modules/package-copies.ts";
import { getMdxEsmCacheDir, runWithCacheDir } from "#veryfront/utils/cache-dir.ts";

const cacheDir = await makeTempDir();
let files = 0;

/** Imports `address` at run time, in a page module of `project`. */
async function loadLate(project: string, address: string) {
  const file = `${getMdxEsmCacheDir()}/${project}/release-1/${files++}.mjs`;
  await mkdir(file.replace(/[^/]*$/, ""), { recursive: true });
  await writeTextFile(file, "export const load = (address) => import(address);");
  return await (await import(toFileUrl(file).href)).load(address);
}

describe("files from another server", () => {
  // Of this file only: the hooks keep the folder that they start with.
  const it = (name: string, run: () => Promise<void>) =>
    test(name, () => runWithCacheDir(cacheDir, run));

  it("gives each project its own copy of a file that it imports by its address", async () => {
    for (const project of ["server-a", "server-b"]) {
      setPackageCopy(project, "release-1", project);
    }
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
      const states = [
        ...await open("server-a"),
        ...await open("server-b"),
        ...await open("server-a"),
      ];
      assertEquals(new Set(states).size, 4);
      assertEquals([...new Set(asked)].sort(), ["/a.js", "/b.js", "/c.js"]);
      await assertRejects(() => loadLate("stranger", address), Error, "no known project");
    } finally {
      await server.shutdown();
    }
  });
});
