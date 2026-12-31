import "#veryfront/schemas/_test-setup.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { DenoAdapter, denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import {
  parseClientRef,
  resolveClientBoundaryModuleUrl,
} from "#veryfront/rendering/rsc/hydrate-client.ts";
import { parseImports } from "#veryfront/transforms/esm/lexer.ts";
import { registerClientExports } from "#veryfront/rendering/rsc/server-jsx/source.ts";
import { prepareRenderModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { createAdapter as createHostedAdapter } from "#veryfront/platform/adapters/fs/veryfront/adapter.test-helpers.ts";
import { wrapFSAdapter } from "#veryfront/platform/adapters/fs/wrapper.ts";
import { runWithRequestContext } from "#veryfront/platform/adapters/fs/veryfront/request-context.ts";
import {
  buildReleaseModuleResponseCacheKey,
  rememberReleaseModuleResponse,
} from "#veryfront/modules/server/module-response-cache.ts";
import { VERSION } from "#veryfront/utils/version.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { buildRelease, registerBuildExtensions } from "./page-module-imports.test-helpers.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";

import { aliasStrategy } from "#veryfront/transforms/import-rewriter/strategies/alias-strategy.ts";
import { relativeStrategy } from "#veryfront/transforms/import-rewriter/strategies/relative-strategy.ts";
import { rewriteWithImportRewriteCore } from "#veryfront/transforms/import-rewriter/core.ts";

for (const extension of ["ts", "tsx", "js", "jsx", "mjs"]) {
  it(`retains the client reference source ending: ${extension}`, async () => {
    const source = await registerClientExports(
      '"use client"; export function Counter() { return "client-marker"; }',
      `/project/components/counter.${extension}`,
      "/project",
      "scope",
    );
    assertStringIncludes(
      source,
      `/_vf_modules/components/counter.${extension}.js?vf_source=exact#Counter`,
    );
  });
}

for (const [clientExt, siblingExt] of [["ts", "tsx"], ["js", "jsx"]]) {
  for (
    const runtime of [
      { name: "local", isLocalProject: true, isProxyMode: false, dev: true },
      { name: "preview", isLocalProject: false, isProxyMode: true, mode: "preview" },
      {
        name: "published standalone",
        isLocalProject: true,
        isProxyMode: false,
        releaseId: "rel-collision",
        mode: "production",
      },
    ]
  ) {
    it({
      name: `serves the referenced ${clientExt} with a ${siblingExt} sibling in ${runtime.name}`,
    }, async () => {
      const projectDir = await makeTempDir({ prefix: "vf-reference-identity-" });
      try {
        await Deno.mkdir(`${projectDir}/components`);
        await Deno.mkdir(`${projectDir}/pages`);
        await Deno.writeTextFile(
          `${projectDir}/pages/index.tsx`,
          `import { Counter } from "../components/counter.${clientExt}"; export default Counter;`,
        );
        const source = '"use client"; export function Counter() { return "client-marker"; }';
        await Deno.writeTextFile(`${projectDir}/components/counter.${clientExt}`, source);
        await Deno.writeTextFile(
          `${projectDir}/components/counter.${siblingExt}`,
          'export function Counter() { return "sibling-marker"; }',
        );
        const registered = await registerClientExports(
          source,
          `${projectDir}/components/counter.${clientExt}`,
          projectDir,
          "scope",
        );
        const reference = /\/_vf_modules\/[^"#]+/.exec(registered)![0];
        const response = await serveModule(new Request(`http://localhost:3000${reference}`), {
          projectId: "test",
          projectDir,
          adapter: denoAdapter,
          ...runtime,
        });
        const body = await response.text();
        assertEquals(
          body.includes("sibling-marker"),
          false,
          `${runtime.name}: substituted sibling, status ${response.status}`,
        );
        assertEquals(response.status, 200);
        assertStringIncludes(body, "client-marker");
        // Imports authored inside client modules must name the same exact file.
        for (const specifier of [`./counter.${clientExt}`, `@/components/counter.${clientExt}`]) {
          const rewritten = await rewriteWithImportRewriteCore({
            code: `import { Counter } from "${specifier}";`,
            strategies: [aliasStrategy, relativeStrategy],
            context: {
              filePath: `${projectDir}/components/parent.tsx`,
              projectDir,
              projectId: "test",
              target: "browser",
              dev: true,
              reactVersion: REACT_DEFAULT_VERSION,
              moduleServerUrl: "/_vf_modules",
            },
          });
          const childAddress = /\/_vf_modules\/[^";]+/.exec(rewritten)![0];
          const child = await serveModule(new Request(`http://localhost:3000${childAddress}`), {
            projectId: "test",
            projectDir,
            adapter: denoAdapter,
            ...runtime,
          });
          assertEquals(child.status, 200);
          const childBody = await child.text();
          if (clientExt === "js") {
            // `./counter.js` keeps the TypeScript convention and shares its
            // address with `./counter`, so it resolves in lookup order (.jsx
            // before .js). Release addresses must not change, so this stays.
            assertStringIncludes(childBody, "sibling-marker");
          } else {
            assertStringIncludes(childBody, "client-marker");
            assertEquals(childBody.includes("sibling-marker"), false);
          }
        }
        // An address without the source ending resolves in lookup order.
        // Client references always carry their ending, so they stay exact.
        const unqualified = await serveModule(
          new Request("http://localhost:3000/_vf_modules/components/counter.js"),
          {
            projectId: "test",
            projectDir,
            adapter: denoAdapter,
            ...runtime,
          },
        );
        assertEquals(unqualified.status, 200);
        assertStringIncludes(await unqualified.text(), "sibling-marker");
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  }
}

it("serves older references and falls back in lookup order for a missing exact source", async () => {
  const dir = await makeTempDir();
  try {
    await Deno.mkdir(`${dir}/components`);
    await Deno.writeTextFile(`${dir}/components/only.tsx`, 'export const marker = "only-marker";');
    const options = {
      projectId: "compatibility",
      projectDir: dir,
      adapter: denoAdapter,
      isLocalProject: true,
    };
    for (const address of ["only", "only.js"]) {
      const response = await serveModule(
        new Request(`http://localhost/_vf_modules/components/${address}`),
        options,
      );
      assertEquals(response.status, 200);
      assertStringIncludes(await response.text(), "only-marker");
    }
    for (const address of ["only.ts.js", "only.js.js", "only.jsx.js"]) {
      const response = await serveModule(
        new Request(`http://localhost/_vf_modules/components/${address}`),
        options,
      );
      assertEquals(response.status, 200);
      assertStringIncludes(await response.text(), "only-marker");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const [clientExt, siblingExt] of [["ts", "tsx"], ["js", "jsx"]]) {
  for (const [collision, missingExact] of [[false, false], [true, false], [true, true]]) {
    it(`admits the exact ${clientExt} reference in hosted projects (collision=${collision}, missingExact=${missingExact})`, async () => {
      const source = '"use client"; export function Counter() { return "client-marker"; }';
      await registerBuildExtensions();
      const release = await buildRelease({
        config: { experimental: { rsc: true } } as VeryfrontConfig,
        files: {
          "app/page.tsx":
            `import { Counter } from "../components/counter.${clientExt}"; export default () => <Counter/>;`,
          [`components/counter.${clientExt}`]: source,
          ...(collision
            ? {
              [`components/counter.${siblingExt}`]:
                'export function Counter() { return "sibling-marker"; }',
            }
            : {}),
        },
      });
      try {
        const registered = await registerClientExports(
          source,
          `${release.dir}/components/counter.${clientExt}`,
          release.dir,
          "scope",
        );
        const address = /\/_vf_modules\/[^"#]+/.exec(registered)![0];
        assertEquals(address, `/_vf_modules/components/counter.${clientExt}.js?vf_source=exact`);
        for (const mode of ["production", "preview"] as const) {
          const hosted = createHostedAdapter({
            projectDir: release.dir,
            veryfront: {
              apiBaseUrl: "https://api.example.test",
              apiToken: "test-token",
              projectSlug: release.projectId,
              cache: { enabled: true },
            },
          });
          const files = Object.entries(release.project.files).map(([path, content]) => ({
            id: path,
            path,
            content,
            size: content.length,
            type: "file",
            updated_at: "2026-01-01T00:00:00.000Z",
          }));
          const read = (path: string) => {
            const key = path.replace(/^\/+/, "");
            const content = missingExact && key === `components/counter.${clientExt}`
              ? undefined
              : release.project.files[key];
            return content === undefined
              ? Promise.reject(new Error(`404 Not Found: ${path}`))
              : Promise.resolve(content);
          };
          Object.assign((hosted as unknown as { client: object }).client, {
            initialize: () => Promise.resolve(),
            getProjectSlug: () => release.projectId,
            getProjectId: () => release.projectId,
            getCachedProject: () => ({ provider: "veryfront", layout: "default" }),
            getReleaseAssetManifest: () =>
              Promise.resolve({ state: "ready", manifest_version: 1, manifest: release.manifest }),
            listAllFiles: () => Promise.resolve(files),
            listPublishedFiles: () => Promise.resolve(files),
            searchFiles: (path: string) =>
              Promise.resolve(files.filter((file) => file.path === path)),
            getFileContent: read,
            getPublishedFileContent: read,
            getFileContentBytesWithinLimit: async (path: string) =>
              new TextEncoder().encode(await read(path)),
            getPublishedFileContentBytesWithinLimit: async (path: string) =>
              new TextEncoder().encode(await read(path)),
          });
          hosted.setContentContext(
            mode === "preview"
              ? { sourceType: "branch", projectSlug: release.projectId, branch: "main" }
              : {
                sourceType: "release",
                projectSlug: release.projectId,
                releaseId: release.releaseId,
              },
          );
          try {
            const options = {
              projectId: release.projectId,
              projectDir: release.dir,
              adapter: { ...denoAdapter, fs: wrapFSAdapter(hosted) },
              mode,
              releaseId: mode === "production" ? release.releaseId : null,
              isLocalProject: false,
              isProxyMode: true,
              config: release.project.config,
            };
            const context = {
              projectSlug: release.projectId,
              projectId: release.projectId,
              token: "test-token",
              productionMode: mode === "production",
              branch: mode === "preview" ? "main" : null,
            };
            const response = await runWithRequestContext(context, async () => {
              await hosted.initialize();
              return await serveModule(new Request(`http://localhost${address}`), options);
            });
            assertEquals(response.status, missingExact ? 404 : 200);
            const body = await response.text();
            if (!missingExact) assertStringIncludes(body, "client-marker");
            assertEquals(body.includes("sibling-marker"), false);
            const legacy = await runWithRequestContext(
              context,
              () =>
                serveModule(
                  new Request("http://localhost/_vf_modules/components/counter.js"),
                  options,
                ),
            );
            assertEquals(legacy.status, collision ? 404 : 200);
            assertEquals((await legacy.text()).includes("sibling-marker"), false);
          } finally {
            hosted.dispose();
          }
        }
      } finally {
        await release.dispose();
      }
    });
  }
}

it("retains an extensionless hosted mjs import without a file listing", async () => {
  const dir = await Deno.realPath(await makeTempDir());
  try {
    await Deno.mkdir(`${dir}/app`);
    await Deno.mkdir(`${dir}/components`);
    await Deno.writeTextFile(
      `${dir}/app/page.tsx`,
      'import { Counter } from "../components/counter"; export default () => <Counter/>;',
    );
    await Deno.writeTextFile(
      `${dir}/components/counter.mjs`,
      '"use client"; export function Counter() { return "client-marker"; }',
    );
    const adapter = new DenoAdapter();
    adapter.fs.readFile = (path) =>
      denoAdapter.fs.readFile(path.endsWith("/counter") ? path + ".mjs" : path);
    adapter.fs.readDir = () => {
      throw Object.assign(new Error("No listing"), { name: "NotSupportedError" });
    };
    const prepared = await prepareRenderModule({
      projectDir: dir,
      modulePath: `${dir}/app/page.tsx`,
      adapter,
      config: { experimental: { rsc: true } } as VeryfrontConfig,
      clientBoundaries: true,
    });
    assertStringIncludes(prepared.module.source, "#Counter");
    assertStringIncludes(
      prepared.module.source,
      "/_vf_modules/components/counter.mjs.js?vf_source=exact#Counter",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const OLDER_SOURCE_LOOKUP_POLICIES = [
  VERSION,
  `${VERSION}:source-filenames-v1`,
  `${VERSION}:source-filenames-v1:hosted`,
];

type PolicyFreeCacheKey = Omit<
  Parameters<typeof buildReleaseModuleResponseCacheKey>[0],
  "runtimeVersion"
>;

function rememberResponseUnderPolicies(
  key: PolicyFreeCacheKey,
  runtimeVersions: string[],
  marker: string,
): Promise<void[]> {
  return Promise.all(
    runtimeVersions.map((runtimeVersion) =>
      rememberReleaseModuleResponse(
        buildReleaseModuleResponseCacheKey({ ...key, runtimeVersion }),
        {
          status: 200,
          headers: [["Content-Type", "application/javascript"]],
          body: `export const cached = "${marker}";`,
        },
      )
    ),
  );
}

/**
 * Seeds stale responses under every older policy, checks they are ignored, then
 * proves the seeded key matches the server's own key by serving a response
 * remembered under the current policy.
 */
async function assertOlderPoliciesIgnored(
  key: PolicyFreeCacheKey,
  currentPolicy: string,
  serve: () => Promise<Response>,
): Promise<void> {
  await rememberResponseUnderPolicies(key, OLDER_SOURCE_LOOKUP_POLICIES, "sibling-marker");
  const response = await serve();
  assertEquals(response.status, 200);
  const body = await response.text();
  assertEquals(body.includes("sibling-marker"), false);
  assertStringIncludes(body, "client-marker");

  await rememberResponseUnderPolicies(key, [currentPolicy], "current-policy-marker");
  const cached = await serve();
  assertEquals(cached.status, 200);
  assertStringIncludes(await cached.text(), "current-policy-marker");
}

it("does not reuse responses cached under the older source lookup policy", async () => {
  const dir = await makeTempDir();
  const releaseId = `rel-policy-${crypto.randomUUID()}`;
  try {
    await Deno.mkdir(`${dir}/components`);
    await Deno.writeTextFile(
      `${dir}/components/counter.ts`,
      'export const marker = "client-marker";',
    );
    const request = new Request(
      `http://localhost/_vf_modules/components/counter.js?vf_release=${releaseId}&vf_runtime=${VERSION}`,
    );
    const options = {
      projectId: "cache-policy",
      projectDir: dir,
      adapter: denoAdapter,
      isLocalProject: true,
      isProxyMode: false,
      releaseId,
      mode: "production",
      reactVersion: REACT_DEFAULT_VERSION,
    };
    await assertOlderPoliciesIgnored(
      {
        projectIdentity: options.projectId,
        projectDir: dir,
        projectSlug: null,
        branch: null,
        releaseId,
        reactVersion: REACT_DEFAULT_VERSION,
        moduleServerOrigin: "http://localhost",
        releaseDependencyManifestVersion: null,
        modulePath: "components/counter.js",
      },
      `${VERSION}:source-filenames-v2`,
      () => serveModule(request.clone(), options),
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

it("does not reuse hosted release responses cached under the older source lookup policy", async () => {
  await registerBuildExtensions();
  const release = await buildRelease({
    config: { experimental: { rsc: true } } as VeryfrontConfig,
    files: {
      "app/page.tsx":
        'import { Counter } from "../components/counter.ts"; export default () => <Counter/>;',
      "components/counter.ts":
        '"use client"; export function Counter() { return "client-marker"; }',
    },
  });
  const hosted = createHostedAdapter({
    projectDir: release.dir,
    veryfront: {
      apiBaseUrl: "https://api.example.test",
      apiToken: "test-token",
      projectSlug: release.projectId,
      cache: { enabled: true },
    },
  });
  try {
    const files = Object.entries(release.project.files).map(([path, content]) => ({
      id: path,
      path,
      content,
      size: content.length,
      type: "file",
      updated_at: "2026-01-01T00:00:00.000Z",
    }));
    const read = (path: string) => {
      const content = release.project.files[path.replace(/^\/+/, "")];
      return content === undefined
        ? Promise.reject(new Error(`404 Not Found: ${path}`))
        : Promise.resolve(content);
    };
    Object.assign((hosted as unknown as { client: object }).client, {
      initialize: () => Promise.resolve(),
      getProjectSlug: () => release.projectId,
      getProjectId: () => release.projectId,
      getCachedProject: () => ({ provider: "veryfront", layout: "default" }),
      getReleaseAssetManifest: () =>
        Promise.resolve({ state: "ready", manifest_version: 1, manifest: release.manifest }),
      listAllFiles: () => Promise.resolve(files),
      listPublishedFiles: () => Promise.resolve(files),
      searchFiles: (path: string) => Promise.resolve(files.filter((file) => file.path === path)),
      getFileContent: read,
      getPublishedFileContent: read,
      getFileContentBytesWithinLimit: async (path: string) =>
        new TextEncoder().encode(await read(path)),
      getPublishedFileContentBytesWithinLimit: async (path: string) =>
        new TextEncoder().encode(await read(path)),
    });
    hosted.setContentContext({
      sourceType: "release",
      projectSlug: release.projectId,
      releaseId: release.releaseId,
    });
    const options = {
      projectId: release.projectId,
      projectDir: release.dir,
      adapter: { ...denoAdapter, fs: wrapFSAdapter(hosted) },
      mode: "production" as const,
      releaseId: release.releaseId,
      isLocalProject: false,
      isProxyMode: true,
      config: release.project.config,
    };
    const context = {
      projectSlug: release.projectId,
      projectId: release.projectId,
      token: "test-token",
      productionMode: true,
      branch: null,
    };
    await runWithRequestContext(context, () => hosted.initialize());
    await assertOlderPoliciesIgnored(
      {
        projectIdentity: release.projectId,
        projectDir: release.dir,
        projectSlug: null,
        branch: null,
        releaseId: release.releaseId,
        reactVersion: REACT_DEFAULT_VERSION,
        moduleServerOrigin: "http://localhost",
        releaseDependencyManifestVersion: null,
        modulePath: "components/counter.js",
      },
      `${VERSION}:source-filenames-v2:hosted`,
      () =>
        runWithRequestContext(context, () =>
          serveModule(
            new Request(
              `http://localhost/_vf_modules/components/counter.js?vf_release=${release.releaseId}&vf_runtime=${VERSION}`,
            ),
            options,
          )),
    );
  } finally {
    hosted.dispose();
    await release.dispose();
  }
});

for (
  const runtime of [
    { name: "local", isLocalProject: true, dev: true },
    { name: "preview", isLocalProject: false, isProxyMode: true, mode: "preview" },
    { name: "standalone", isLocalProject: true, releaseId: "rel-exact", mode: "production" },
  ] as const
) {
  it(`refuses a generated reference to a missing source in ${runtime.name}`, async () => {
    const dir = await makeTempDir();
    try {
      await Deno.mkdir(`${dir}/components`);
      await Deno.mkdir(`${dir}/pages`);
      await Deno.writeTextFile(`${dir}/pages/index.tsx`, 'import "../components/only.tsx";');
      await Deno.writeTextFile(
        `${dir}/components/only.tsx`,
        'export const marker = "sibling-marker";',
      );
      const registered = await registerClientExports(
        '"use client"; export const marker = "missing-marker";',
        `${dir}/components/only.ts`,
        dir,
        "scope",
      );
      const reference = /\/_vf_modules\/[^"#]+/.exec(registered)![0];
      const options = { projectId: "exact", projectDir: dir, adapter: denoAdapter, ...runtime };
      const request = (address: string) => {
        const url = new URL(address, "http://localhost");
        if (runtime.releaseId) {
          url.searchParams.set("vf_release", runtime.releaseId);
          url.searchParams.set("vf_runtime", VERSION);
        }
        return new Request(url);
      };
      // A cached authored fallback must not answer the generated reference.
      const authored = await serveModule(
        request("/_vf_modules/components/only.ts.js"),
        options,
      );
      assertEquals(authored.status, 200);
      await authored.text();
      const response = await serveModule(request(reference), options);
      assertEquals(response.status, 404);
      assertEquals((await response.text()).includes("sibling-marker"), false);
      const again = await serveModule(
        request("/_vf_modules/components/only.ts.js"),
        options,
      );
      assertEquals(again.status, 200);
      await again.text();
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

for (const specifier of ["./Provider.tsx", "@/components/Provider.tsx", "./Provider.jsx"]) {
  it(`shares the hydrated provider URL with the import ${specifier}`, async () => {
    const dir = await makeTempDir();
    try {
      await Deno.mkdir(`${dir}/components`);
      const manifest = { version: 1, hash: "abc123", modules: [] };
      const boundary = async (file: string, source: string) => {
        const path = `${dir}/components/${file}.tsx`;
        await Deno.writeTextFile(path, source);
        const registered = await registerClientExports(source, path, dir, "scope");
        const ref = parseClientRef(/\/_vf_modules\/[^"]+#default/.exec(registered)![0])!;
        return new URL(
          resolveClientBoundaryModuleUrl(manifest, ref, "rsc-module")!,
          "http://localhost",
        );
      };
      const provider = await boundary("Provider", '"use client"; export default { value: 1 };');
      const consumer = await boundary(
        "Consumer",
        `"use client"; import context from "${specifier}"; export default function Consumer() { return context.value; }`,
      );
      await Deno.mkdir(`${dir}/pages`);
      await Deno.writeTextFile(`${dir}/pages/index.tsx`, 'import "../components/Consumer.tsx";');
      for (
        const runtime of [
          { isLocalProject: true, dev: true },
          { isLocalProject: false, isProxyMode: true, mode: "preview" },
          { isLocalProject: true, isProxyMode: false, mode: "production", releaseId: "rel-state" },
        ] as const
      ) {
        const options = { projectId: dir, projectDir: dir, adapter: denoAdapter, ...runtime };
        const response = await serveModule(new Request(consumer), options);
        assertEquals(response.status, 200);
        const imports = await parseImports(await response.text());
        const edge = imports.find(({ n }) => n?.includes("Provider"))!.n!;
        assertEquals(new URL(edge, consumer).href, provider.href, JSON.stringify(runtime));
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
