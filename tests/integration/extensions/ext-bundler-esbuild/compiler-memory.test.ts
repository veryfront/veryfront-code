/** Small fixtures for compiler allocation boundaries. */
import { assertEquals, assertMatch } from "#veryfront/testing/assert.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { runCheck } from "../../../../extensions/ext-bundler-esbuild/src/source-check.ts";
import { compilerCommand } from "../../../../extensions/ext-bundler-esbuild/src/compiler-command.ts";

// The kernel boundary is Linux-specific; other platforms retain their existing command.
describe("compiler allocation boundary", () => {
  it("preserves arguments outside Linux", () => {
    const command = ["compiler", "a b", "$(exit 1)"];
    assertEquals(compilerCommand(command, "service", "darwin"), command);
    assertEquals(compilerCommand(command, "service", "win32"), command);
  });

  it("bounds a source check compiler", { ignore: process.platform !== "linux" }, async () => {
    const output = await runCheck({
      command: compilerCommand(["/bin/sh", "-c", "ulimit -Sd; ulimit -Hd"], "check"),
      args: [],
      size: 0,
      output: true,
    });
    const limits = output.trim().split("\n").map(Number);
    assertEquals(limits.length, 2);
    for (const limit of limits) assertEquals(limit > 0 && limit <= 131072, true);
  });

  it("bounds the managed shared compiler", { ignore: process.platform !== "linux" }, async () => {
    const { createRequire } = await import("node:module");
    const { readFile } = await import("node:fs/promises");
    const childProcess = createRequire(import.meta.url)(
      "node:child_process",
    ) as typeof import("node:child_process");
    const previous = childProcess.spawn;
    const dir = await makeTempDir();
    const file = `${dir}/limits`;
    childProcess.spawn = ((...args: Parameters<typeof previous>) => {
      if (Array.isArray(args[1]) && args[1].includes("--ping")) {
        const argv = [...args[1]];
        const script = argv[1];
        assertMatch(script!, /exec "\$@"/);
        // Observe the bounded shell before exec without reading protected /proc files.
        argv[1] = script!.replace(
          'exec "$@"',
          `ulimit -Sd > ${JSON.stringify(file)}\nulimit -Hd >> ${JSON.stringify(file)}\nexec "$@"`,
        );
        return Reflect.apply(previous, childProcess, [args[0], argv, args[2]]);
      }
      return Reflect.apply(previous, childProcess, args);
    }) as typeof previous;
    const { EsbuildBundler } = await import(
      "../../../../extensions/ext-bundler-esbuild/src/esbuild-bundler.ts"
    );
    const bundler = new EsbuildBundler();
    try {
      const result = await bundler.transform({
        code: "export const value: number = 1;",
        loader: "ts",
      });
      assertMatch(result.code, /value = 1/);
      const limits = await readFile(file, "utf8");
      assertEquals(limits.trim(), "524288\n524288");
    } finally {
      try {
        await bundler.stop();
      } finally {
        childProcess.spawn = previous;
        await Deno.remove(dir, { recursive: true });
      }
    }
  });

  it("sets check runtime targets inside the kernel boundary", {
    ignore: process.platform !== "linux",
  }, () => {
    const [executable, ...args] = compilerCommand([
      "/bin/sh",
      "-c",
      'printf "%s\\n" "$GOMEMLIMIT" "$GOGC" "$GOMAXPROCS"; ulimit -Sd; ulimit -Hd',
    ], "check");
    const result = spawnSync(executable!, args, { encoding: "utf8" });
    assertEquals(result.status, 0, result.stderr);
    assertEquals(result.stdout.trim(), "16MiB\n10\n2\n131072\n131072");
  });

  it("sets the compiler boundary before exec", { ignore: process.platform !== "linux" }, () => {
    const [executable, ...args] = compilerCommand(["/bin/sh", "-c", "ulimit -Sd; ulimit -Hd"]);
    const result = spawnSync(executable!, args, { encoding: "utf8" });
    assertEquals(result.status, 0, result.stderr);
    const limits = result.stdout.trim().split("\n").map(Number);
    assertEquals(limits.length, 2);
    for (const limit of limits) assertEquals(limit > 0 && limit <= 524288, true);
  });

  it("preserves lower inherited boundaries", { ignore: process.platform !== "linux" }, () => {
    const command = compilerCommand(["/bin/sh", "-c", "ulimit -Sd; ulimit -Hd"]);
    const result = spawnSync(
      "/bin/sh",
      ["-c", 'ulimit -d 65536; exec "$@"', "fixture", ...command],
      {
        encoding: "utf8",
      },
    );
    assertEquals(result.status, 0, result.stderr);
    assertEquals(result.stdout.trim(), "65536\n65536");
  });

  it(
    "passes compiler arguments without shell evaluation",
    { ignore: process.platform !== "linux" },
    () => {
      const [executable, ...args] = compilerCommand([
        "/bin/sh",
        "-c",
        'printf "%s\\n" "$@"',
        "fixture",
        "a b",
        "$(exit 1)",
      ]);
      const result = spawnSync(executable!, args, { encoding: "utf8" });
      assertEquals(result.status, 0, result.stderr);
      assertEquals(result.stdout, "a b\n$(exit 1)\n");
      assertMatch(executable!, /^\//);
    },
  );
});
