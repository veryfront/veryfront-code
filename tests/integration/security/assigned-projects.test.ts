/**
 * A server limited to its assigned projects refuses others before it reads
 * their source. Each run gets its own process, because the settings are read at
 * startup and evaluated project code leaves marks.
 */
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";

describe("server assigned to projects", () => {
  for (
    const [name, mode] of [
      ["serves only the pinned project and linked environments when limited", "limited"],
      ["serves every project the proxy sends when not limited", "unlimited"],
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
          new URL("./assigned-projects.fixture.ts", import.meta.url).pathname,
          mode!,
        ],
        env: { VERYFRONT_HOST_ASSIGNED_PROJECTS_ONLY: "" },
        stdout: "piped",
        stderr: "piped",
        signal: AbortSignal.timeout(60_000),
      }).output();
      const decoder = new TextDecoder();
      assertEquals(output.code, 0, decoder.decode(output.stderr) + decoder.decode(output.stdout));
    });
  }
});
