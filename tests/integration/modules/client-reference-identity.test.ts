import "#veryfront/schemas/_test-setup.ts";
import type { VeryfrontConfig } from "#veryfront/config";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { registerClientExports } from "#veryfront/rendering/rsc/server-jsx/source.ts";
import { prepareRenderModule } from "#veryfront/routing/api/module-loader/loader.ts";
import { buildRelease, registerBuildExtensions } from "./page-module-imports.test-helpers.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";

for (const extension of ["ts", "tsx", "js", "jsx", "mjs"]) {
  it(`retains the client reference source ending: ${extension}`, async () => {
    const source = await registerClientExports(
      '"use client"; export function Counter() { return "client-marker"; }',
      `/project/components/counter.${extension}`,
      "/project",
      "scope",
    );
    assertStringIncludes(source, `/_vf_modules/components/counter.${extension}.js#Counter`);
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
      sanitizeOps: false,
      sanitizeResources: false,
    }, async () => {
      const projectDir = await Deno.makeTempDir({ prefix: "vf-reference-identity-" });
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
        const reference = registered.match(/\/_vf_modules\/[^"#]+/)![0];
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
        const legacy = await serveModule(
          new Request("http://localhost:3000/_vf_modules/components/counter.js"),
          {
            projectId: "test",
            projectDir,
            adapter: denoAdapter,
            ...runtime,
          },
        );
        assertEquals(legacy.status, 404);
        assertEquals((await legacy.text()).includes("sibling-marker"), false);
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  }
}

it("retains unambiguous older references and never substitutes for a missing exact source", async () => {
  const dir = await Deno.makeTempDir();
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
    for (const address of ["only.ts.js", "only.js.js"]) {
      const response = await serveModule(
        new Request(`http://localhost/_vf_modules/components/${address}`),
        options,
      );
      assertEquals(response.status, 404);
      assertEquals((await response.text()).includes("only-marker"), false);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const [clientExt, siblingExt] of [["ts", "tsx"], ["js", "jsx"]]) {
  it(`admits the exact ${clientExt} reference in hosted published and Preview projects`, async () => {
    const source = '"use client"; export function Counter() { return "client-marker"; }';
    await registerBuildExtensions();
    const release = await buildRelease({
      config: { experimental: { rsc: true } } as VeryfrontConfig,
      files: {
        "app/page.tsx":
          `import { Counter } from "../components/counter.${clientExt}"; export default () => <Counter/>;`,
        [`components/counter.${clientExt}`]: source,
        [`components/counter.${siblingExt}`]:
          'export function Counter() { return "sibling-marker"; }',
      },
    });
    try {
      const registered = await registerClientExports(
        source,
        `${release.dir}/components/counter.${clientExt}`,
        release.dir,
        "scope",
      );
      const address = registered.match(/\/_vf_modules\/[^"#]+/)![0];
      for (const mode of ["production", "preview"] as const) {
        const options = {
          projectId: release.projectId,
          projectDir: release.dir,
          adapter: denoAdapter,
          mode,
          releaseId: mode === "production" ? release.releaseId : null,
          isLocalProject: false,
          isProxyMode: true,
          config: release.project.config,
        };
        const response = await serveModule(new Request(`http://localhost${address}`), options);
        assertEquals(response.status, 200);
        const body = await response.text();
        assertStringIncludes(body, "client-marker");
        assertEquals(body.includes("sibling-marker"), false);
      }
    } finally {
      await release.dispose();
    }
  });
}

it("retains an extensionless hosted mjs import without a file listing", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir());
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
    const adapter = {
      ...denoAdapter,
      fs: {
        ...denoAdapter.fs,
        readFileBytesWithinLimit: denoAdapter.fs.readFileBytesWithinLimit!.bind(denoAdapter.fs),
        readFile: (path: string) =>
          denoAdapter.fs.readFile(path.endsWith("/counter") ? path + ".mjs" : path),
        async *readDir(): AsyncIterable<Deno.DirEntry> {
          throw Object.assign(new Error("No listing"), { name: "NotSupportedError" });
        },
      },
    };
    const prepared = await prepareRenderModule({
      projectDir: dir,
      modulePath: `${dir}/app/page.tsx`,
      adapter,
      config: { experimental: { rsc: true } } as VeryfrontConfig,
      clientBoundaries: true,
    });
    assertStringIncludes(prepared.module.source, "#Counter");
    assertStringIncludes(prepared.module.source, "/_vf_modules/components/counter.mjs.js#Counter");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
