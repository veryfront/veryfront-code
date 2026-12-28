import { assert, assertEquals } from "#std/assert";

Deno.test("the Runs contract entry retains no Node builtin", async () => {
  const output = await new Deno.Command(Deno.execPath(), {
    args: [
      "bundle",
      "--platform=browser",
      "--no-check",
      "src/runs/contract/index.ts",
    ],
    cwd: new URL("../../../", import.meta.url),
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(output.success, new TextDecoder().decode(output.stderr));
  assertEquals(
    new TextDecoder().decode(output.stdout).match(/["']node:[^"']+/g),
    null,
  );
});
