import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { registerClientExports } from "#veryfront/rendering/rsc/server-jsx/source.ts";
import { serveModule } from "./module-server.ts";

for (const extension of ["ts", "tsx", "js", "jsx", "mjs"]) {
  it(`retains the client reference source ending: ${extension}`, async () => {
    const source = await registerClientExports(
      '"use client"; export function Counter() { return "client-marker"; }',
      `/project/components/counter.${extension}`,
      "/project",
      "scope",
    );
    assertStringIncludes(source, `/_vf_modules/components/counter.${extension}#Counter`);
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
        if (response.ok) assertStringIncludes(body, "client-marker");
      } finally {
        await Deno.remove(projectDir, { recursive: true });
      }
    });
  }
}
