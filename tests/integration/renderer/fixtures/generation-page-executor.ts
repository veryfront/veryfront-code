// Run the unchanged HTTP and page orchestration layers inside one generation process.
import "#veryfront/schemas/_test-setup.ts";
import process from "node:process";
import { AsyncLocalStorage } from "node:async_hooks";
import { relative } from "#veryfront/compat/path";
import { runtime } from "#veryfront/platform/adapters/registry.ts";
import type { RuntimeModuleReference } from "#veryfront/platform/adapters/base.ts";
import { SSRHandler } from "#veryfront/server/handlers/request/ssr/ssr.handler.ts";
import { validateVeryfrontConfig } from "#veryfront/config";
import { MdxContentProcessor } from "@veryfront/ext-content-mdx";
import { EsbuildBundler, EsModuleLexer } from "@veryfront/ext-bundler-esbuild";
import { TailwindCSSProcessor } from "@veryfront/ext-css-tailwind";
import { register } from "#veryfront/extensions/contracts.ts";
import { installMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { createPreparedRenderModuleLoader } from "#veryfront/rendering/prepared-module-loader.ts";

const [moduleUrl, coordinator, projectDir, bindingData] = process.argv.slice(2);
if (!moduleUrl || !coordinator || !projectDir || !bindingData) {
  throw new Error("Missing fixture arguments");
}
const expected = JSON.parse(bindingData);
const modules = await import(moduleUrl);
const adapter = await runtime.get();
const imports = new AsyncLocalStorage<string[]>();
const loader = await createPreparedRenderModuleLoader({
  binding: expected.binding,
  projectDir,
  sources: modules.sources,
  packages: modules.packages,
  maxEntries: 64,
});
if (
  loader.identity.scopeId !== expected.identity.scopeId ||
  loader.identity.generationId !== expected.identity.generationId
) throw new Error("Prepared loader generation did not match its host binding");
Object.defineProperty(adapter, "moduleLoader", {
  value: Object.freeze({
    importModule: async (reference: RuntimeModuleReference) => {
      const key = reference.kind === "package"
        ? reference.specifier
        : relative(projectDir, reference.path).replaceAll("\\", "/");
      const requestImports = imports.getStore();
      if (!requestImports) throw new Error("Prepared imports require a request scope");
      requestImports.push(key);
      return await loader.importModule(reference);
    },
  }),
});
register("ContentProcessor", new MdxContentProcessor());
register("Bundler", new EsbuildBundler());
register("ModuleLexer", new EsModuleLexer());
register("CSSProcessor", new TailwindCSSProcessor());
const config = validateVeryfrontConfig({ react: { version: modules.react.version } });
const handler = new SSRHandler();
const coordinateFetch = globalThis.fetch.bind(globalThis);
installMockFetch(() => {
  throw new Error("The page executor must not fetch dependency sources");
});

const server = await adapter.serve((request) =>
  imports.run([], async () => {
    const admitted = await coordinateFetch(`${coordinator}/admitted`, { method: "POST" });
    await admitted.arrayBuffer();
    const gate = await coordinateFetch(`${coordinator}/continue`);
    await gate.arrayBuffer();
    const marker = request.headers.get("x-fixture-nonce")!;
    const req = new Request(`http://localhost/page?marker=${encodeURIComponent(marker)}`, {
      headers: { accept: "text/html", "cache-control": "no-cache" },
    });
    const result = await handler.handle(req, {
      projectDir,
      adapter,
      config,
      securityConfig: null,
      projectId: expected.binding.projectId,
      projectSlug: "generation-test",
      releaseId: "release-test",
      resolvedEnvironment: "production",
      requestContext: { token: "", slug: "generation-test", branch: null, mode: "production" },
      isLocalProject: false,
      // This fixture is a dedicated project process, never the shared host.
      allowHostProjectCodeExecution: true,
    });
    if (!result.response || result.response.status !== 200) {
      throw new Error(`Page pipeline returned ${result.response?.status ?? "no response"}`);
    }
    for (
      const required of [
        "app/page/page.mdx",
        "app/layout.tsx",
        "app/page/layout.mdx",
        "react",
        "react-dom/server",
        "veryfront/context",
        "veryfront/router",
      ]
    ) {
      if (!imports.getStore()!.includes(required)) {
        throw new Error(`Prepared import was not used: ${required}`);
      }
    }
    return result.response;
  }), { hostname: "127.0.0.1", port: 0 });
const ready = await coordinateFetch(`${coordinator}/ready`, {
  method: "POST",
  body: String(server.addr.port),
});
await ready.arrayBuffer();
