import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv, withTempDir } from "#veryfront/testing/deno-compat.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  readProjectDependencies,
  rewriteExternalImports,
} from "#veryfront/routing/api/module-loader/external-import-rewriter.ts";
import { buildTarball } from "../../../../cli/test-utils/template-tarball.ts";

describe("source runner npm dependencies", () => {
  for (const mode of ["none", "auto"]) {
    it(`prepares a declared import from an empty cache with nodeModulesDir=${mode}`, {
      ignore: !isDeno,
    }, () =>
      withTempDir(async (dir) => {
        const name = "vf-runner-declared";
        const version = "1.0.0";
        const manifest = { name, version, type: "module", main: "index.js" };
        const archive = await buildTarball([
          { path: "package/package.json", content: JSON.stringify(manifest) },
          { path: "package/index.js", content: "export default 42;" },
        ]);
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", archive));
        const integrity = "sha512-" + btoa(String.fromCharCode(...digest));
        const requests: string[] = [];
        const registry = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
          const { pathname, origin } = new URL(req.url);
          requests.push(pathname);
          if (pathname === "/package.tgz") return new Response(archive);
          if (pathname !== "/" + name) return new Response(null, { status: 404 });
          const dist = { tarball: origin + "/package.tgz", integrity };
          return Response.json({
            name,
            "dist-tags": { latest: version },
            versions: { [version]: { ...manifest, dist } },
          });
        });
        const cwd = Deno.cwd();
        try {
          Deno.chdir(dir);
          await Deno.writeTextFile(".npmrc", `registry=http://127.0.0.1:${registry.addr.port}/\n`);
          await Deno.writeTextFile("deno.json", JSON.stringify({ nodeModulesDir: mode }));
          await Deno.mkdir("project");
          await Deno.writeTextFile(
            "project/package.json",
            JSON.stringify({ dependencies: { [name]: version, unused: version } }),
          );
          const env = { DENO_DIR: dir + "/cache", HOME: dir };
          await withEnv({ ...env, WORKER_ISOLATION_PROCESS: "1" }, async () => {
            const project = dir + "/project";
            const deps = await readProjectDependencies(project, Deno);
            const code = `import answer from "${name}"; postMessage(answer);`;
            await rewriteExternalImports(code, project, Deno, deps, { frameworkLinkage: "host" });
            assertEquals(requests, []);
            const source = await rewriteExternalImports(
              code,
              project,
              Deno,
              deps,
              { frameworkLinkage: "worker" },
            );
            assertEquals(requests, ["/" + name, "/package.tgz"]);
            const before = [...requests];
            // The real worker imports prepared source dynamically from a data URL.
            const url = "data:text/javascript," + encodeURIComponent(source);
            await Deno.writeTextFile(
              "worker.js",
              `
                const worker = new Worker(new URL("./entry.js", import.meta.url), { type: "module" });
                worker.onmessage = ({ data }) => { console.log(data); worker.terminate(); };
                worker.postMessage(${JSON.stringify(url)});
              `,
            );
            await Deno.writeTextFile("entry.js", "onmessage = ({ data }) => import(data);");
            const result = await new Deno.Command(Deno.execPath(), {
              args: ["run", "--cached-only", "--allow-read=.", "worker.js"],
              signal: AbortSignal.timeout(10_000),
              clearEnv: true,
              env,
            }).output();
            assert(result.success, new TextDecoder().decode(result.stderr));
            assertEquals(new TextDecoder().decode(result.stdout).trim(), "42");
            assertEquals(requests, before);
          });
        } finally {
          Deno.chdir(cwd);
          await registry.shutdown();
        }
      }));
  }
});
