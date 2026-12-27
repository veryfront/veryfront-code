import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";

it("releases completed request contexts after repeated cache construction and GC", async () => {
  const output = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--cached-only",
      "--frozen",
      "--allow-read",
      "--allow-env",
      "--deny-net",
      "--v8-flags=--expose-gc",
      new URL("./data-fetching-cache.memory.test-helpers.ts", import.meta.url).href,
    ],
    env: { VF_DISABLE_LRU_INTERVAL: "0" },
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(output.success, true, new TextDecoder().decode(output.stderr));
  assertEquals(JSON.parse(new TextDecoder().decode(output.stdout)), { before: 0, after: 0 });
});
