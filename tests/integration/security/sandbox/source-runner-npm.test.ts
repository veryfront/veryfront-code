import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv, withTempDir } from "#veryfront/testing/deno-compat.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import {
  readProjectDependencies,
  rewriteExternalImports,
} from "#veryfront/routing/api/module-loader/external-import-rewriter.ts";
import { cacheSourceRunnerPackages } from "#veryfront/security/sandbox/project-runner-process.ts";
import { buildTarball } from "../../../../cli/test-utils/template-tarball.ts";

describe("source runner npm dependencies", () => {
  it(
    "reports a missing package without exposing registry diagnostics",
    { ignore: !isDeno },
    () =>
      withTempDir(async (dir) => {
        const registry = Deno.serve(
          { hostname: "127.0.0.1", port: 0, onListen() {} },
          () => new Response(null, { status: 404 }),
        );
        try {
          await Deno.writeTextFile(
            dir + "/.npmrc",
            `registry=http://127.0.0.1:${registry.addr.port}/\n`,
          );
          await withEnv({ DENO_DIR: dir + "/cache", HOME: dir }, async () => {
            const error = await assertRejects(() =>
              cacheSourceRunnerPackages(["npm:vf-runner-missing@1"])
            );
            assert(error instanceof Error);
            assertEquals(
              error.message,
              "could not cache source dependencies (package or version unavailable)",
            );
          });
        } finally {
          await registry.shutdown();
        }
      }),
  );

  for (
    const { mode, layout, specifier = "bare" } of [
      { mode: "none", layout: "shared" },
      { mode: "auto", layout: "shared" },
      { mode: "auto", layout: "package-only" },
      { mode: "none", layout: "frozen" },
      { mode: "none", layout: "shared", specifier: "subpath" },
      { mode: "none", layout: "shared", specifier: "mapped" },
    ]
  ) {
    const title = `loads a cold declared import (${layout}, nodeModulesDir=${mode}, ${specifier})`;
    it(title, { ignore: !isDeno }, () =>
      withTempDir(async (dir) => {
        const name = "vf-runner-declared";
        const version = "1.0.0";
        const manifest = {
          name,
          version,
          type: "module",
          exports: specifier === "bare" ? "./index.js" : { "./client": "./index.js" },
        };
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
          const project = dir + "/project";
          const framework = dir + "/framework";
          await Deno.mkdir(project);
          await Deno.mkdir(framework);
          await Deno.writeTextFile(
            dir + "/.npmrc",
            `registry=http://127.0.0.1:${registry.addr.port}/\n`,
          );
          await Deno.writeTextFile(
            framework + "/deno.json",
            JSON.stringify({ nodeModulesDir: mode }),
          );
          Deno.chdir(layout === "shared" ? framework : project);
          const lock = JSON.stringify({ version: "5", specifiers: {} });
          if (layout === "frozen") {
            await Deno.writeTextFile(
              "deno.json",
              JSON.stringify({ lock: { frozen: true }, nodeModulesDir: "none" }),
            );
            await Deno.writeTextFile("deno.lock", lock);
          }
          await Deno.writeTextFile(
            project + "/package.json",
            JSON.stringify({ dependencies: { [name]: version, unused: version } }),
          );
          const env = { DENO_DIR: dir + "/cache", HOME: dir };
          await withEnv({ ...env, WORKER_ISOLATION_PROCESS: "1" }, async () => {
            const deps = await readProjectDependencies(project, Deno);
            // Import-map targets have already been externalized by the loader.
            let target = name;
            if (specifier === "mapped") target = `npm:${name}@${version}/client`;
            else if (specifier === "subpath") target = `${name}/client`;
            const code = `import answer from "${target}"; postMessage(answer);`;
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
            if (layout === "frozen") {
              assertEquals(await Deno.readTextFile(project + "/deno.lock"), lock);
            }
            const before = [...requests];
            // The real worker imports prepared source dynamically from a data URL.
            const url = "data:text/javascript," + encodeURIComponent(source);
            await Deno.writeTextFile(
              framework + "/worker.js",
              `
                const worker = new Worker(new URL("./entry.js", import.meta.url), { type: "module" });
                worker.onmessage = ({ data }) => { console.log(data); worker.terminate(); };
                worker.postMessage(${JSON.stringify(url)});
              `,
            );
            await Deno.writeTextFile(
              framework + "/entry.js",
              "onmessage = ({ data }) => import(data);",
            );
            const result = await new Deno.Command(Deno.execPath(), {
              args: [
                "run",
                "--cached-only",
                `--allow-read=${framework}`,
                framework + "/worker.js",
              ],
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
