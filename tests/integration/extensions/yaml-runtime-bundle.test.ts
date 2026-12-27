import { fileURLToPath } from "node:url";
import { assertEquals } from "@std/assert";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";

Deno.test("YAML runtime bundle matches the frozen official browser entry", async () => {
  const output = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--frozen",
      "-A",
      fileURLToPath(new URL("../../../extensions/ext-yaml/scripts/prebundle.ts", import.meta.url)),
      "--check",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(output.success, true, new TextDecoder().decode(output.stderr));
});

Deno.test("YAML generation does not depend on Deno's internal bundler npm cache", async () => {
  const cache = await makeTempDir({ prefix: "yaml-bundler-cache-" });
  const platform = Deno.build.os === "windows" ? "win32" : Deno.build.os;
  const arch = Deno.build.arch === "x86_64" ? "x64" : "arm64";
  // A restored cache can contain the native package directory without its
  // executable. Deno's built-in bundler trusts that directory and fails copying
  // its private esbuild version, even though the repo's pinned bundler is intact.
  await Deno.mkdir(
    `${cache}/npm/registry.npmjs.org/@esbuild/${platform}-${arch}/0.25.5/bin`,
    { recursive: true },
  );
  try {
    const output = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--frozen",
        "-A",
        fileURLToPath(
          new URL("../../../extensions/ext-yaml/scripts/prebundle.ts", import.meta.url),
        ),
        "--check",
      ],
      env: { DENO_DIR: cache },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(output.success, true, new TextDecoder().decode(output.stderr));
  } finally {
    await Deno.remove(cache, { recursive: true });
  }
});

Deno.test("YAML parsing succeeds with all host permissions denied", async () => {
  const source = `
    const { parseYamlSource } = await import(${
    JSON.stringify(new URL("../../../extensions/ext-yaml/src/adapter.ts", import.meta.url).href)
  });
    let envDenied = false;
    try { Deno.env.get("LOG_TOKENS"); } catch (error) { envDenied = error instanceof Deno.errors.NotCapable; }
    if (!envDenied) throw new Error("Environment access must stay denied");
    const parsed = parseYamlSource(${
    JSON.stringify(["enabled: true", "items:", "  - scoped", ""].join(String.fromCharCode(10)))
  });
    console.log(JSON.stringify({ envDenied, parsed }));
  `;
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "--frozen", "--cached-only", "--no-prompt", "-"],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(5_000),
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(source));
  await writer.close();
  const output = await child.output();
  assertEquals(output.success, true, new TextDecoder().decode(output.stderr));
  assertEquals(JSON.parse(new TextDecoder().decode(output.stdout)), {
    envDenied: true,
    parsed: { enabled: true, items: ["scoped"] },
  });
});
