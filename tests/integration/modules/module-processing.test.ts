import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { stop } from "#veryfront/extensions/bundler/index.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";

Deno.test({
  name: "module processing scales to large import lists",
  fn: async () => {
    const projectDir = await makeTempDirWithOptions({ prefix: "vf-processing-" });
    const imports: Record<string, string> = {};
    for (let i = 0; i < 5000; i++) imports[`alias${i}/`] = `./lib/${i}/`;
    await Deno.mkdir(`${projectDir}/components`);
    await Deno.writeTextFile(`${projectDir}/deno.json`, JSON.stringify({ imports }));
    async function serve(name: string, source: string): Promise<number> {
      await Deno.writeTextFile(`${projectDir}/components/${name}`, source);
      const start = performance.now();
      const response = await serveModule(
        new Request(`http://localhost/_vf_modules/components/${name}`),
        { projectId: "processing-test", projectDir, adapter: denoAdapter, dev: true },
      );
      const body = await response.text();
      assertEquals(response.status, 200, body.slice(0, 300));
      return performance.now() - start;
    }
    try {
      await serve("warmup.js", "export default 1;");
      for (const [name, host] of [["urls.js", "example.org"], ["packages.js", "esm.sh"]]) {
        const source = Array.from(
          { length: 16000 },
          (_, i) => `import "https://${host}/example${i}@1.0.0/module.js";`,
        ).join("\n");
        const elapsed = await serve(name!, source);
        console.log(`${name}: ${source.length} characters in ${Math.round(elapsed)}ms`);
        assert(elapsed < 3000, `${name} processing took ${Math.round(elapsed)}ms`);
      }
    } finally {
      await stop();
      await Deno.remove(projectDir, { recursive: true });
    }
  },
});
