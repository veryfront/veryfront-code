import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { stop } from "#veryfront/extensions/bundler/index.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";

Deno.test({
  name: "module processing preserves large MDX code samples",
  fn: async () => {
    await ensureDefaultParserContracts();
    const projectDir = await makeTempDirWithOptions({ prefix: "vf-mdx-processing-" });
    await Deno.mkdir(`${projectDir}/components`);
    try {
      for (
        const [name, source] of Object.entries({
          warmup: "# Hello",
          inline: "`<script `".repeat(1000),
          fenced: "```html\n" + "<script ".repeat(6000) + "\n```",
        })
      ) {
        await Deno.writeTextFile(`${projectDir}/components/${name}.mdx`, source);
        const start = performance.now();
        const response = await serveModule(
          new Request(`http://localhost/_vf_modules/components/${name}.mdx`),
          { projectId: "mdx-processing", projectDir, adapter: denoAdapter, dev: true },
        );
        const body = await response.text();
        assertEquals(response.status, 200, body.slice(0, 300));
        const elapsed = Math.round(performance.now() - start);
        console.log(`${name}: ${source.length} characters in ${elapsed}ms`);
        assert(elapsed < 3000, `${name} processing took ${elapsed}ms`);
      }
      for (
        const [name, source] of Object.entries({
          separated: "`<script` ".repeat(80000),
          fenced: "```html\n" + "<script ".repeat(100000) + "\n```",
          paragraphs: "`<script`\n\n".repeat(70000),
        })
      ) {
        await Deno.writeTextFile(`${projectDir}/components/${name}.mdx`, source);
        const start = performance.now();
        const response = await serveModule(
          new Request(`http://localhost/_vf_modules/components/${name}.mdx`),
          { projectId: "mdx-processing", projectDir, adapter: denoAdapter, dev: true },
        );
        const body = await response.text();
        const elapsed = Math.round(performance.now() - start);
        console.log(`${name}: ${source.length} characters rejected in ${elapsed}ms`);
        assertEquals(response.status, 500);
        assert(body.includes("MDX source exceeds 262144 characters"), body.slice(0, 300));
        assert(elapsed < 3000, `${name} processing took ${elapsed}ms`);
      }
    } finally {
      await stop();
      await Deno.remove(projectDir, { recursive: true });
    }
  },
});
