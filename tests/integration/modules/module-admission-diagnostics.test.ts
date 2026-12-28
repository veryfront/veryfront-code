import "#veryfront/schemas/_test-setup.ts";
import "#veryfront/transforms/mdx/compiler/__tests__/content-processor-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { makeTempDirWithOptions } from "#veryfront/testing/deno-compat.ts";
import { ensureDefaultParserContracts } from "#veryfront/extensions/parser/defaults.ts";
import { denoAdapter } from "#veryfront/platform/adapters/runtime/deno/index.ts";
import { stop } from "#veryfront/extensions/bundler/index.ts";
import { serveModule } from "#veryfront/modules/server/module-server.ts";

Deno.test("module admission returns a public MDX size diagnostic", async () => {
  await ensureDefaultParserContracts();
  const projectDir = await makeTempDirWithOptions({ prefix: "vf-module-admission-" });
  try {
    await Deno.writeTextFile(
      `${projectDir}/reference.mdx`,
      "Ordinary reference prose. ".repeat(11000),
    );
    const response = await serveModule(
      new Request("http://localhost/_vf_modules/reference.mdx"),
      { projectId: "module-admission-diagnostic", projectDir, adapter: denoAdapter, dev: false },
    );
    assertEquals(response.status, 500);
    assertStringIncludes(
      await response.text(),
      "MDX source exceeds 262144 characters. Split the content into smaller documents.",
    );
  } finally {
    await stop();
    await Deno.remove(projectDir, { recursive: true });
  }
});
