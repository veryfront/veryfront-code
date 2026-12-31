import "#veryfront/schemas/_test-setup.ts";
import { fileURLToPath } from "node:url";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";

describe("files from another server", () => {
  it("gives each project its own copy of a file that it imports by its address", async () => {
    const { success, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-check",
        // Runtime imports can change the lockfile. Reuse the installed dependency tree.
        "--node-modules-dir=manual",
        "--no-lock",
        "--allow-all",
        `--config=${fileURLToPath(new URL("../../../deno.json", import.meta.url))}`,
        fileURLToPath(new URL("./fixtures/package-copies-server.ts", import.meta.url)),
        await makeTempDir(),
      ],
      env: { VERYFRONT_SEPARATE_PAGE_PACKAGES: "1", NO_COLOR: "1" },
    }).output();
    assertEquals(success, true, new TextDecoder().decode(stderr));
    const shown = JSON.parse(new TextDecoder().decode(stdout).trim().split("\n").at(-1)!);

    // An installed hook stays active for the lifetime of the process.
    assertEquals(shown.separate, true);
    // Stored scripts then native scripts, with visits by A, B and A in each group.
    assertEquals(shown.scripts, [1, 1, 2, 3, 2, 4]);
    assertEquals(shown.blobs, [0, 1, 0]);
    assertEquals(shown.dependencies, shown.states);
    // Both files of the first project, both of the second, and the first project's again.
    assertEquals(shown.states, [0, 1, 2, 3, 0, 1]);
    assertEquals(shown.asked, ["/a.js", "/b.js", "/c.js"]);
    assertStringIncludes(shown.unowned, "no known project");
    assertStringIncludes(shown.refused, "no known project");
  });
});
