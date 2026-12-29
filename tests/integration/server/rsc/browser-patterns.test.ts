import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/plugins/__tests__/code-parser-setup.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";
import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { recordRequestPeerFromTransport } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { stop } from "#veryfront/platform/compat/esbuild.ts";
import { DevFileHandler } from "#veryfront/server/handlers/dev/files/dev-file.handler.ts";
import { bundleDevFile } from "#veryfront/server/handlers/dev/files/esbuild-bundler.ts";
import type { HandlerContext } from "#veryfront/server/handlers/types.ts";
import { handleRSCEndpoint } from "#veryfront/server/services/rsc/endpoints/endpoint-router.ts";
import {
  bundleBrowserModuleWithMetadata,
  validateBrowserModuleBundle,
} from "#veryfront/server/shared/browser-module-bundler.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { afterAll, describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { base64urlEncode } from "#veryfront/utils/base64url.ts";

describe("browser import pattern roots", () => {
  afterAll(stop);

  it("uses project matches for joined paths, attributes and cache validation", async () => {
    const adapter = createMockAdapter();
    const options = { adapter, projectDir: "/sample" };
    const entry = "/sample/app/entry.ts";
    adapter.fs.files.set(
      entry,
      [
        'export const load = name => require("../texts/" + name + ".txt");',
        'export const image = name => import(`../images/${name}.svg`, {with: {type:"text"}});',
        'export const either = flag => import(flag ? "../fixed.ts" : `../texts/${"one"}.txt`);',
      ].join("\n"),
    );
    adapter.fs.files.set("/sample/fixed.ts", "export default 42");
    adapter.fs.files.set("/sample/texts/one.txt", "first");
    adapter.fs.files.set("/sample/images/sample.svg", "<svg/>");
    const bundle = await bundleBrowserModuleWithMetadata(entry, options);
    const module = await import("data:text/javascript," + encodeURIComponent(bundle.source));
    assertEquals(module.load("one"), "first");
    assertEquals((await module.image("sample")).default, "<svg/>");
    assertEquals((await module.either(true)).default, 42);
    assertEquals((await module.either(false)).default, "first");
    assertEquals(await validateBrowserModuleBundle(bundle, options), true);
    adapter.fs.files.set("/sample/texts/two.txt", "second");
    assertEquals(await validateBrowserModuleBundle(bundle, options), false);
  });

  it("builds suffix-free imports beside unrelated assets", async () => {
    for (const expression of ['"./widgets/" + name', "`./widgets/${name}`"]) {
      const adapter = createMockAdapter();
      adapter.fs.files.set(
        "/sample/app/entry.ts",
        `export const load = name => import(${expression});`,
      );
      adapter.fs.files.set("/sample/app/widgets/a.ts", "export default 42;");
      adapter.fs.files.set("/sample/app/widgets/logo.svg", "<svg/>");
      adapter.fs.files.set("/sample/app/widgets/LICENSE", "Fixture license text");
      const bundle = await bundleBrowserModuleWithMetadata("/sample/app/entry.ts", {
        adapter,
        projectDir: "/sample",
      });
      assertStringIncludes(bundle.source, "/_vf_modules/app/");
      assertEquals(bundle.source.includes("Fixture license text"), false);
    }
  });

  it("retains unsupported-file errors for suffix-free CommonJS patterns", async () => {
    for (const expression of ['"./widgets/" + name', "`./widgets/${name}`"]) {
      for (
        const [filename, content] of [["logo.svg", "<svg/>"], ["LICENSE", "Fixture license text"]]
      ) {
        const adapter = createMockAdapter();
        adapter.fs.files.set(
          "/sample/app/entry.ts",
          `export const load = name => require(${expression});`,
        );
        adapter.fs.files.set("/sample/app/widgets/a.ts", "export default 42;");
        adapter.fs.files.set("/sample/app/widgets/" + filename, content);
        await assertRejects(() =>
          bundleBrowserModuleWithMetadata("/sample/app/entry.ts", {
            adapter,
            projectDir: "/sample",
          })
        );
      }
    }
  });

  it("does not list a linked folder in a fixed prefix", async () => {
    const adapter = createMockAdapter();
    const projectDir = "/sample";
    adapter.fs.files.set(
      "/sample/entry.ts",
      "export const load = name => import(`./linked/items/${name}.txt`);",
    );
    const visited: string[] = [];
    adapter.fs.readDir = async function* (path) {
      visited.push(path);
      yield { name: "linked", isDirectory: true, isFile: false, isSymlink: true };
    };
    await bundleBrowserModuleWithMetadata("/sample/entry.ts", { adapter, projectDir });
    assertEquals(visited, [projectDir]);
  });

  for (const local of [true, false]) {
    for (const route of ["modules", "dev", "rsc"]) {
      it(`uses project files for ${route} (${local ? "disk" : "stored"})`, async () => {
        const dir = await Deno.realPath(await makeTempDir());
        const projectDir = dir + "/project";
        const stored = createMockAdapter();
        const adapter = local ? denoAdapter : stored;
        const entry = "app/page.tsx";
        const project = {
          projectDir,
          adapter,
          isLocalProject: local,
          projectId: crypto.randomUUID(),
          config: { experimental: { rsc: true } },
        };
        try {
          await Deno.mkdir(projectDir + "/app", { recursive: true });
          await Deno.mkdir(dir + "/other");
          await Deno.writeTextFile(dir + "/other/a.txt", "OTHER_FILE");
          if (!local) await Deno.writeTextFile(projectDir + "/app/extra.txt", "OTHER_FILE");
          const files = {
            [entry]:
              '"use client"; export { joined } from "./nested.ts"; export const load = name => import(`./${name}.txt`); export default () => null;',
            "app/nested.ts":
              'export const joined = name => require("../../other/" + name + ".txt");',
            "app/intro.txt": "PROJECT_TEXT",
          };
          for (const [path, content] of Object.entries(files)) {
            const file = projectDir + "/" + path;
            if (local) await Deno.writeTextFile(file, content);
            else stored.fs.files.set(file, content);
          }
          async function request() {
            if (route === "modules") {
              return await serveModule(new Request("http://localhost/_vf_modules/app/page.js"), {
                ...project,
                // Exercise the hosted client boundary with either storage adapter.
                isLocalProject: false,
                dev: false,
                mode: "preview",
                isProxyMode: !local,
              });
            }
            if (route === "rsc") {
              return await handleRSCEndpoint({
                ...project,
                pathname: "/_veryfront/rsc/module",
                allowHostProjectCodeExecution: local,
                req: new Request("http://localhost/_veryfront/rsc/module?rel=app%2Fpage.tsx"),
              });
            }
            const ctx = { ...project, securityConfig: null } as HandlerContext;
            const req = new Request(
              "http://localhost/_veryfront/fs/" + base64urlEncode(entry) + ".js",
              { headers: { host: "localhost" } },
            );
            recordRequestPeerFromTransport(req, {
              runtime: "deno",
              transport: "tcp",
              hostname: "127.0.0.1",
            });
            const result = await new DevFileHandler().handle(req, ctx);
            if (local) return result.response;
            assertEquals(result.continue, true);
            return new Response(await bundleDevFile(projectDir + "/" + entry, ctx));
          }
          const response = await request();
          const source = await response?.text() ?? "";
          assertEquals(response?.status, 200);
          assertStringIncludes(source, "PROJECT_TEXT");
          assertEquals(source.includes("OTHER_FILE"), false);
        } finally {
          await Deno.remove(dir, { recursive: true });
        }
      });
    }
  }
});
