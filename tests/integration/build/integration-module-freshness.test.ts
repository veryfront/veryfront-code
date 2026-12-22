import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";

describe("integration module freshness", () => {
  it("checks both formatted outputs without overwriting stale or missing files", async () => {
    const root = new URL("../../../", import.meta.url);
    const fixture = await makeTempDir();
    const run = (check: boolean) =>
      new Deno.Command(Deno.execPath(), {
        cwd: fixture,
        args: [
          "run",
          "--frozen",
          "--config",
          new URL("deno.json", root).pathname,
          "-A",
          new URL("scripts/build/generate-integrations-module.ts", root)
            .pathname,
          ...(check ? ["--check"] : []),
        ],
        stdout: "piped",
        stderr: "piped",
      }).output();
    try {
      await Deno.mkdir(`${fixture}/templates/integrations`, {
        recursive: true,
      });
      await Deno.mkdir(`${fixture}/src/integrations`, { recursive: true });
      assertEquals((await run(false)).success, true);
      assertEquals((await run(true)).success, true);
      for (const name of ["_data.ts", "_tool_summaries.ts"]) {
        const path = `${fixture}/src/integrations/${name}`;
        const original = await Deno.readTextFile(path);
        await Deno.writeTextFile(path, original + "// hand edit\n");
        const stale = await run(true);
        assertEquals(stale.success, false);
        assertStringIncludes(new TextDecoder().decode(stale.stderr), name);
        assertStringIncludes(
          new TextDecoder().decode(stale.stderr),
          "Run deno run -A scripts/build/generate-integrations-module.ts.",
        );
        assertEquals(
          await Deno.readTextFile(path),
          original + "// hand edit\n",
        );
        await Deno.remove(path);
        assertEquals((await run(true)).success, false);
        assertEquals(await Deno.stat(path).catch(() => null), null);
        assertEquals((await run(false)).success, true);
        assertEquals(await Deno.readTextFile(path), original);
      }
      assertEquals((await run(true)).success, true);
    } finally {
      await Deno.remove(fixture, { recursive: true });
    }
  });
});
