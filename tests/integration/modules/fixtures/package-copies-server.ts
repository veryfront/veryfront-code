/**
 * Loads files from a server at run time, in page modules of two projects, and prints what
 * they got. Such an import changes the lock file, so this runs without one.
 */
import { mkdir, writeTextFile } from "#veryfront/testing/deno-compat.ts";
import { toFileUrl } from "#veryfront/compat/path/index.ts";
import { arePackagesSeparate, setPackageCopy } from "#veryfront/modules/package-copies.ts";
import { getMdxEsmCacheDir, runWithCacheDir } from "#veryfront/utils/cache-dir.ts";

let files = 0;

/** Imports `address` at run time, in a page module of `project`. */
async function loadLate(project: string, address: string) {
  const file = `${getMdxEsmCacheDir()}/${project}/release-1/${files++}.mjs`;
  await mkdir(file.replace(/[^/]*$/, ""), { recursive: true });
  await writeTextFile(file, "export const load = (address) => import(address);");
  return await (await import(toFileUrl(file).href)).load(address);
}

await runWithCacheDir(Deno.args[0]!, async () => {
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
  const address = `http://localhost:${server.addr.port}/a.js#part`;
  const states: object[] = [];
  for (const project of ["server-a", "server-b", "server-a"]) {
    const module = await loadLate(project, address);
    states.push(module.state, (await module.late()).state);
  }
  const refused = await loadLate("stranger", address).then(() => "loaded", String);
  await server.shutdown();
  console.log(JSON.stringify({
    separate: arePackagesSeparate(),
    states: states.map((state) => states.indexOf(state)),
    asked: [...new Set(asked)].sort((a, b) => a.localeCompare(b)),
    refused,
  }));
});
