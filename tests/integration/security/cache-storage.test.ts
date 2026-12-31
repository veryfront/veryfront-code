/**
 * Pages and API routes keep their web caches between requests, and each project
 * and environment on a server has its own. Each run gets its own process.
 */
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";

describe("web caches of a server", () => {
  for (
    const [name, mode] of [
      ["belong to one project and environment behind a proxy", "proxy"],
      ["belong to one project when the server finds projects in folders", "local"],
    ]
  ) {
    it(name!, { ignore: !isDeno }, async () => {
      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--no-check",
          "--node-modules-dir=manual",
          "--frozen",
          "--unstable-worker-options",
          "--unstable-net",
          "--allow-all",
          new URL("./cache-storage.fixture.ts", import.meta.url).pathname,
          mode!,
        ],
        stdout: "piped",
        stderr: "piped",
        signal: AbortSignal.timeout(60_000),
      }).output();
      const decoder = new TextDecoder();
      assertEquals(output.code, 0, decoder.decode(output.stderr) + decoder.decode(output.stdout));
    });
  }
});
