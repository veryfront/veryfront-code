import { assertEquals, assertStringIncludes } from "#std/assert";
import { describe, it } from "#std/testing/bdd";
import { formatGeneratedModuleEntries } from "./integrations-module-format.ts";

describe("formatGeneratedModuleEntries", () => {
  it("does not emit a dangling comma when there are no entries", () => {
    const output = formatGeneratedModuleEntries([]);

    assertEquals(output, "");
  });

  it("emits a trailing comma only when entries are present", () => {
    const output = formatGeneratedModuleEntries(["  one", "  two"]);

    assertStringIncludes(output, "  one,\n  two,");
  });
});

describe("integration module freshness", () => {
  it("checks both formatted outputs without overwriting stale or missing files", async () => {
    const root = new URL("../../", import.meta.url);
    const fixture = await Deno.makeTempDir();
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
        assertEquals(
          await Deno.readTextFile(path),
          original + "// hand edit\n",
        );
        await Deno.remove(path);
        assertEquals((await run(true)).success, false);
        assertEquals(await Deno.stat(path).catch(() => null), null);
        await Deno.writeTextFile(path, original);
      }
      assertEquals((await run(true)).success, true);
    } finally {
      await Deno.remove(fixture, { recursive: true });
    }
  });
});
