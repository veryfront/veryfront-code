/** Small subprocess fixtures for source-check lifetime ownership. */
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import process from "node:process";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { spawn } from "node:child_process";
import { runCheckSupervisor } from "../../../../extensions/ext-bundler-esbuild/src/check-supervisor.mjs";
import {
  runCheck,
  SourceCheckError,
} from "../../../../extensions/ext-bundler-esbuild/src/source-check.ts";

const DENO_EVAL = [
  Deno.execPath(),
  "eval",
  "--no-config",
  "--no-lock",
  "--node-modules-dir=none",
];

async function until(check: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = performance.now() + 5_000;
  do {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (performance.now() < deadline);
  return false;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("source check lifetime", () => {
  it("reports a check without a diagnostic as an incomplete check", async () => {
    const error = await assertRejects(
      () => runCheck({ command: [...DENO_EVAL, "Deno.exit(2)"], args: [], size: 0 }),
      SourceCheckError,
      "Source check ended with 2",
    );
    assertEquals(error.errors[0]?.location, null);
  });

  it("holds repeated signaled checks while admitting changed input", async () => {
    const dir = await makeTempDir();
    const launches = `${dir}/launches`;
    const fixture = `const fs = require("node:fs");
      fs.appendFileSync(${JSON.stringify(launches)}, "start\\n");
      let input = "";
      process.stdin.on("data", chunk => input += chunk);
      process.stdin.on("end", () => {
        if (input === "first") process.kill(process.pid, "SIGKILL");
        else process.stdout.write("done");
      });`;
    const command = ["node", "--eval", fixture, "--"];
    try {
      const run = { command, args: [], code: "first", size: 5, output: true };
      await assertRejects(() => runCheck(run), Error, "Source check ended with");
      await assertRejects(() => runCheck(run), Error, "Source check retry is cooling down");
      assertEquals((await Deno.readTextFile(launches)).trim().split("\n").length, 1);
      assertEquals(await runCheck({ ...run, code: "other" }), "done");
      assertEquals((await Deno.readTextFile(launches)).trim().split("\n").length, 2);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("does not hold ordinary diagnostic failures or caller cancellation", async () => {
    const dir = await makeTempDir();
    const launches = `${dir}/launches`;
    const fixture = `require("node:fs").appendFileSync(${JSON.stringify(launches)}, "start\\n");
      process.stderr.write("[ERROR] ordinary diagnostic\\n"); process.exit(1);`;
    try {
      const run = { command: ["node", "--eval", fixture, "--"], args: [], code: "first", size: 5 };
      for (let attempt = 0; attempt < 2; attempt++) {
        await assertRejects(() => runCheck(run), Error, "ordinary diagnostic");
      }
      assertEquals((await Deno.readTextFile(launches)).trim().split("\n").length, 2);
      const controller = new AbortController();
      controller.abort(new Error("caller cancelled"));
      await assertRejects(
        () => runCheck({ ...run, signal: controller.signal }),
        Error,
        "caller cancelled",
      );
      await assertRejects(() => runCheck(run), Error, "ordinary diagnostic");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("reaps a check after its parent is killed", async () => {
    const dir = await makeTempDir();
    const file = `${dir}/pid`;
    const fixture =
      `import process from "node:process"; await (await import("node:fs/promises")).writeFile(${
        JSON.stringify(file)
      }, String(process.pid)); setInterval(() => {}, 1000);`;
    const module = new URL(
      "../../../../extensions/ext-bundler-esbuild/src/source-check.ts",
      import.meta.url,
    ).href;
    const code = `import { runCheck } from ${JSON.stringify(module)}; await runCheck({command: ${
      JSON.stringify(["node", "--input-type=module", "--eval", fixture, "--"])
    }, args: [], size: 0});`;
    const parent = new Deno.Command(Deno.execPath(), {
      args: [...DENO_EVAL.slice(1), code],
      stdout: "null",
      stderr: "inherit",
    }).spawn();
    let pid: number | undefined;
    try {
      assert(
        await until(async () => {
          try {
            pid = Number(await Deno.readTextFile(file));
            return !!pid;
          } catch {
            return false;
          }
        }),
        "the fixture did not start",
      );
      assert(alive(pid!));
      parent.kill("SIGKILL");
      await parent.status;
      assert(await until(() => !alive(pid!)), "the check outlived its parent");
    } finally {
      try {
        parent.kill("SIGKILL");
      } catch { /* Already exited. */ }
      await parent.status;
      if (pid && alive(pid)) Deno.kill(pid, "SIGKILL");
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("reaps stalled checks when caller death is hidden behind input backpressure", async () => {
    const dir = await makeTempDir();
    const module = new URL(
      "../../../../extensions/ext-bundler-esbuild/src/source-check.ts",
      import.meta.url,
    ).href;
    try {
      for (const runtime of ["node", "deno"]) {
        const file = `${dir}/${runtime}`;
        // An ordinary fixture deliberately leaves stdin unread.
        const fixture = `import process from "node:process";
          await (await import("node:fs/promises")).writeFile(${
          JSON.stringify(file)
        }, JSON.stringify([process.pid, process.ppid]));
          setInterval(() => {}, 1000);`;
        const source = `import { runCheck } from ${JSON.stringify(module)};
          const code = "a".repeat(8 * 1024 * 1024);
          await runCheck({command: ${
          JSON.stringify(["node", "--input-type=module", "--eval", fixture, "--"])
        },
            args: [], code, size: code.length});`;
        const args = runtime === "node"
          ? ["--import", "./tests/node/resolver.mjs", "--input-type=module", "--eval", source]
          : [...DENO_EVAL.slice(1), source];
        const parent = new Deno.Command(runtime, { args, stdout: "null", stderr: "inherit" })
          .spawn();
        let pids: number[] = [];
        try {
          assert(
            await until(async () => {
              try {
                pids = JSON.parse(await Deno.readTextFile(file));
                return pids.length === 2;
              } catch {
                return false;
              }
            }),
            "stalled fixture did not start",
          );
          parent.kill("SIGKILL");
          await parent.status;
          assert(
            await until(() => pids.every((pid) => !alive(pid))),
            `${runtime}: stalled check or supervisor outlived its caller`,
          );
        } finally {
          try {
            parent.kill("SIGKILL");
          } catch { /* Already exited. */ }
          await parent.status;
          for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
        }
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("ends checks and releases admission when their supervisor exits first", async () => {
    const dir = await makeTempDir();
    const pids: number[] = [];
    try {
      for (let i = 0; i < 6; i++) {
        const file = `${dir}/${i}`;
        const fixture = `import process from "node:process";
          await (await import("node:fs/promises")).writeFile(${
          JSON.stringify(file)
        }, JSON.stringify([process.pid, process.ppid]));
          process.kill(process.ppid, "SIGKILL");
          setInterval(() => {}, 1000);`;
        let supervisorPid = 0;
        const controller = new AbortController();
        const pending = runCheck({
          command: ["node", "--input-type=module", "--eval", fixture, "--"],
          args: [],
          size: 0,
          signal: controller.signal,
          output: true,
        }).catch(() => undefined);
        assert(
          await until(async () => {
            try {
              [pids[i], supervisorPid] = JSON.parse(await Deno.readTextFile(file));
              return !!pids[i];
            } catch {
              return false;
            }
          }),
          "fixture did not start or admission was not released",
        );
        assert(await until(() => !alive(supervisorPid)), "supervisor did not exit");
        controller.abort();
        await pending;
        assert(await until(() => !alive(pids[i]!)), "check survived its supervisor");
      }
      assertEquals(
        await runCheck({
          command: [...DENO_EVAL, "console.log('done')"],
          args: [],
          size: 0,
          output: true,
        }),
        "done\n",
      );
    } finally {
      for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("refuses oversized output and admits the next check after cleanup", async () => {
    const dir = await makeTempDir();
    const file = `${dir}/output-pid`;
    let pid = 0;
    try {
      const fixture = `await Deno.writeTextFile(${JSON.stringify(file)}, String(Deno.pid));
        console.log("x".repeat(64 * 1024 * 1024 + 1)); setInterval(() => {}, 1000);`;
      for (let i = 0; i < 6; i++) {
        await assertRejects(
          () => runCheck({ command: [...DENO_EVAL, fixture], args: [], size: 0, output: true }),
          Error,
          "Source check output exceeds its limit",
        );
        pid = Number(await Deno.readTextFile(file));
        assert(await until(() => !alive(pid)), "refused check was not reaped");
      }
      assertEquals(
        await runCheck({
          command: [...DENO_EVAL, "console.log('done')"],
          args: [],
          size: 0,
          output: true,
        }),
        "done\n",
      );
    } finally {
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("reaps refused checks through a Node supervisor", async () => {
    const dir = await makeTempDir();
    const file = `${dir}/refused-pid`;
    const module = new URL(
      "../../../../extensions/ext-bundler-esbuild/src/source-check.ts",
      import.meta.url,
    ).href;
    const fixture = `require("node:fs").writeFileSync(${JSON.stringify(file)}, String(process.pid));
      process.stdout.write("x".repeat(64 * 1024 * 1024 + 1)); setInterval(() => {}, 1000);`;
    const source = `import { runCheck } from ${JSON.stringify(module)};
      import { readFileSync } from "node:fs";
      for (let i = 0; i < 3; i++) {
        let failure;
        try {
          await runCheck({command: [process.execPath, "--eval", ${JSON.stringify(fixture)}, "--"],
            args: [], size: 0, output: true});
        } catch (error) { failure = error; }
        if (!failure?.message.includes("output exceeds its limit")) {
          throw failure ?? new Error("check unexpectedly completed");
        }
        const pid = Number(readFileSync(${JSON.stringify(file)}, "utf8"));
        const deadline = performance.now() + 5000;
        let alive = true;
        while (alive && performance.now() < deadline) {
          try { process.kill(pid, 0); } catch { alive = false; }
          if (alive) await new Promise(resolve => setTimeout(resolve, 20));
        }
        if (alive) throw new Error("refused compiler was not reaped");
      }
      console.log("done");`;
    try {
      const result = await new Deno.Command("node", {
        args: ["--import", "./tests/node/resolver.mjs", "--input-type=module", "--eval", source],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(result.success, new TextDecoder().decode(result.stderr));
      assertEquals(new TextDecoder().decode(result.stdout), "done\n");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("accepts output within the allowance and discards unrequested output", async () => {
    const fixture = `console.log("x".repeat(64 * 1024 * 1024 - 1));`;
    const result = await runCheck({
      command: [...DENO_EVAL, fixture],
      args: [],
      size: 0,
      output: true,
    });
    assertEquals(result.length, 64 * 1024 * 1024);
    assertEquals(
      await runCheck({
        command: [...DENO_EVAL, fixture],
        args: [],
        size: 0,
      }),
      "",
    );
  });

  it("counts UTF-8 bytes and allows output expansion for larger files", async () => {
    await assertRejects(
      () =>
        runCheck({
          command: [...DENO_EVAL, 'console.log("語".repeat(22_369_622))'],
          args: [],
          size: 0,
          output: true,
        }),
      Error,
      "Source check output exceeds its limit",
    );
    const source = "//" + "x".repeat(128 * 1024);
    const fixture =
      'await new Response(Deno.stdin.readable).text(); console.log("x".repeat(2 * 1024 * 1024 - 1));';
    assertEquals(
      (await runCheck({
        command: [...DENO_EVAL, fixture],
        args: [],
        code: source,
        size: source.length,
        output: true,
      })).length,
      2 * 1024 * 1024,
    );
  });

  it("runs a check from a compiled entry point", async () => {
    const dir = await makeTempDir();
    const entry = `${dir}/main.ts`;
    const binary = `${dir}/check${Deno.build.os === "windows" ? ".exe" : ""}`;
    const module =
      new URL("../../../../extensions/ext-bundler-esbuild/src/source-check.ts", import.meta.url)
        .href;
    const command = [...DENO_EVAL, "console.log('compiled')"];
    await Deno.writeTextFile(
      entry,
      `
      import { runCheck } from ${JSON.stringify(module)};
      console.log(await runCheck({command: ${
        JSON.stringify(command)
      }, args: [], size: 0, output: true}));
    `,
    );
    try {
      const built = await new Deno.Command(Deno.execPath(), {
        args: ["compile", "--no-config", "--no-check", "--allow-all", "--output", binary, entry],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(built.success, new TextDecoder().decode(built.stderr));
      const result = await new Deno.Command(binary).output();
      assert(result.success, new TextDecoder().decode(result.stderr));
      assertEquals(new TextDecoder().decode(result.stdout), "compiled\n\n");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("loads source checks in Node without module syntax detection", async () => {
    const module = new URL(
      "../../../../extensions/ext-bundler-esbuild/src/source-check.ts",
      import.meta.url,
    ).href;
    const source = `import { runCheck } from ${JSON.stringify(module)};
      console.log(await runCheck({
        command: [process.execPath, "--eval", "console.log('done')", "--"],
        args: [], size: 0, output: true
      }));`;
    const result = await new Deno.Command("node", {
      args: [
        "--no-experimental-detect-module",
        "--import",
        "./tests/node/resolver.mjs",
        "--input-type=module",
        "--eval",
        source,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(result.success, new TextDecoder().decode(result.stderr));
    assertEquals(new TextDecoder().decode(result.stdout), "done\n\n");
  });

  it("lets a Node supervisor exit while its caller keeps the control pipe open", async () => {
    const source =
      `await (${runCheckSupervisor.toString()})([process.execPath, "--eval", "console.log('done')"]);`;
    const child = spawn("node", ["--input-type=module", "--eval", source], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let error = "";
    child.stdout!.on("data", (chunk) => output += chunk.toString());
    child.stderr!.on("data", (chunk) => error += chunk.toString());

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const code = await Promise.race([
        new Promise((resolve, reject) => {
          child.once("close", resolve);
          child.once("error", reject);
        }),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Node supervisor did not exit")), 5_000);
        }),
      ]);
      assertEquals(code, 0, error);
      assert(/^\d+\ndone\n$/.test(output), output);
    } finally {
      clearTimeout(timeout);
      child.stdin!.destroy();
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });

  it("forwards separate compiler arguments", async () => {
    const args = Array.from({ length: 1500 }, (_, i) => `--define:v${i}="${"a".repeat(100)}"`);
    const command = [...DENO_EVAL, "console.log(Deno.args.length)"];
    assertEquals(await runCheck({ command, args, size: 0, output: true }), "1503\n");
  });

  it("ignores project runtime configuration", async () => {
    const dir = await makeTempDir();
    try {
      await Deno.writeTextFile(`${dir}/deno.json`, "invalid configuration");
      const command = [...DENO_EVAL, "console.log('done')"];
      assertEquals(
        await runCheck({ command, args: [], size: 0, cwd: dir, output: true }),
        "done\n",
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("rejects failed spawns without losing admission", async () => {
    const dir = await makeTempDir();
    await Deno.remove(dir);
    const command = [...DENO_EVAL, "console.log('done')"];
    for (let i = 0; i < 6; i++) {
      let failed = false;
      try {
        await runCheck({ command, args: [], size: 0, cwd: dir });
      } catch {
        failed = true;
      }
      assert(failed);
    }
    assertEquals(await runCheck({ command, args: [], size: 0, output: true }), "done\n");
  });

  let hasBun = false;
  try {
    hasBun = new Deno.Command("bun", { args: ["--version"], stdout: "null", stderr: "null" })
      .outputSync().success;
  } catch { /* Optional runtime; Deno and Node are always exercised above. */ }
  it({
    name: "keeps a Bun check alive until it completes",
    ignore: !hasBun,
  }, async () => {
    const module = new URL(
      "../../../../extensions/ext-bundler-esbuild/src/source-check.ts",
      import.meta.url,
    ).href;
    const dir = await makeTempDir();
    await Deno.remove(dir);
    const source = `import { runCheck } from ${JSON.stringify(module)};
        for (let i = 0; i < 6; i++) {
          try {
            await runCheck({command: [process.execPath, "--eval", ""], args: [], size: 0, cwd: ${
      JSON.stringify(dir)
    }});
            throw new Error("unexpected success");
          } catch (error) {
            if (error.message === "unexpected success") throw error;
          }
        }
        const command = [process.execPath, "--eval", "setTimeout(() => console.log('done'), 1000)"];
        console.log(await runCheck({command, args: [], size: 0, output: true}));`;
    const result = await new Deno.Command("bun", {
      args: ["--eval", source],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(result.success, new TextDecoder().decode(result.stderr));
    assertEquals(new TextDecoder().decode(result.stdout), "done\n\n");
  });

  it({
    name: "runs immediate Bun checks without extra descriptor connection errors",
    ignore: !hasBun || process.platform === "win32",
  }, async () => {
    const module = new URL(
      "../../../../extensions/ext-bundler-esbuild/src/source-check.ts",
      import.meta.url,
    ).href;
    const source = `import { runCheck } from ${JSON.stringify(module)};
      for (let i = 0; i < 200; i++) {
        await runCheck({command: ["/usr/bin/true"], args: [], size: 0});
      }
      console.log("done");`;
    const result = await new Deno.Command("bun", {
      args: ["--eval", source],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(result.success, new TextDecoder().decode(result.stderr));
    assertEquals(new TextDecoder().decode(result.stdout), "done\n");
    assertEquals(new TextDecoder().decode(result.stderr), "");
  });

  it("drains large inputs through Node and Bun supervisors", async () => {
    const module = new URL(
      "../../../../extensions/ext-bundler-esbuild/src/source-check.ts",
      import.meta.url,
    ).href;
    for (const runtime of hasBun ? ["node", "bun"] : ["node"]) {
      const source = `import { runCheck } from ${JSON.stringify(module)};
        const code = "export const value = '日本語';\\n".repeat(100_000);
        for (let i = 0; i < 20; i++) {
          const output = await runCheck({command: [...${JSON.stringify(DENO_EVAL)},
            "const source = await new Response(Deno.stdin.readable).text(); await Deno.stdout.write(new TextEncoder().encode(source));"],
            args: [], code, size: code.length, output: true});
          if (output !== code) throw new Error("Truncated source check output");
        }
        console.log("done");`;
      const args = runtime === "node"
        ? ["--import", "./tests/node/resolver.mjs", "--input-type=module", "--eval", source]
        : ["--eval", source];
      const result = await new Deno.Command(runtime, { args, stdout: "piped", stderr: "piped" })
        .output();
      assert(result.success, new TextDecoder().decode(result.stderr));
      assertEquals(new TextDecoder().decode(result.stdout), "done\n");
    }
  });

  it("preserves the signal when a check is terminated", async () => {
    for (const signal of ["SIGKILL", "SIGTERM"] as const) {
      await assertRejects(
        () =>
          runCheck({
            command: [...DENO_EVAL, `Deno.kill(Deno.pid, "${signal}")`],
            args: [],
            size: 0,
          }),
        Error,
        `Source check ended with ${signal}`,
      );
    }
  });

  it("preserves termination signals through Node and Bun supervisors", async () => {
    const module = new URL(
      "../../../../extensions/ext-bundler-esbuild/src/source-check.ts",
      import.meta.url,
    ).href;
    for (const runtime of hasBun ? ["node", "bun"] : ["node"]) {
      const source = `import { runCheck } from ${JSON.stringify(module)};
        for (const signal of ["SIGKILL", "SIGTERM"]) {
          let failure;
          try {
            await runCheck({command: [...${JSON.stringify(DENO_EVAL)},
              'Deno.kill(Deno.pid, "' + signal + '")'], args: [], size: 0});
          } catch (error) { failure = error; }
          if (!failure?.message.endsWith("Source check ended with " + signal)) {
            throw failure ?? new Error("check unexpectedly completed");
          }
          console.log(signal);
        }`;
      const args = runtime === "node"
        ? ["--import", "./tests/node/resolver.mjs", "--input-type=module", "--eval", source]
        : ["--eval", source];
      const result = await new Deno.Command(runtime, {
        args,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(result.success, new TextDecoder().decode(result.stderr));
      assertEquals(new TextDecoder().decode(result.stdout), "SIGKILL\nSIGTERM\n");
    }
  });

  it("forwards a large UTF-8 input and drains the complete output", async () => {
    const code = "export const value = '日本語';\n".repeat(10_000);
    const fixture =
      "const source = await new Response(Deno.stdin.readable).text(); await Deno.stdout.write(new TextEncoder().encode(source));";
    assertEquals(
      await runCheck({
        command: [...DENO_EVAL, fixture],
        args: [],
        code,
        size: code.length,
        output: true,
      }),
      code,
    );
  });

  it("keeps output and exit status through the supervisor", async () => {
    const command = [...DENO_EVAL, "console.log('done')"];
    assertEquals(await runCheck({ command, args: [], size: 0, output: true }), "done\n");
  });
});
