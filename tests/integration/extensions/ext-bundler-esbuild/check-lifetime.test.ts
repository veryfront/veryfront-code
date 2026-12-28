/** Small subprocess fixtures for source-check lifetime ownership. */
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import process from "node:process";
import { spawn } from "node:child_process";
import { runCheckSupervisor } from "../../../../extensions/ext-bundler-esbuild/src/check-supervisor.js";
import { runCheck } from "../../../../extensions/ext-bundler-esbuild/src/source-check.ts";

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
  it("reaps a check after its parent is killed", async () => {
    const dir = await Deno.makeTempDir();
    const file = `${dir}/pid`;
    const fixture = `await Deno.writeTextFile(${
      JSON.stringify(file)
    }, String(Deno.pid)); setInterval(() => {}, 1000);`;
    const module = new URL(
      "../../../../extensions/ext-bundler-esbuild/src/source-check.ts",
      import.meta.url,
    ).href;
    const code = `import { runCheck } from ${JSON.stringify(module)}; await runCheck({command: ${
      JSON.stringify([Deno.execPath(), "eval", fixture])
    }, args: [], size: 0});`;
    const parent = new Deno.Command(Deno.execPath(), {
      args: ["eval", code],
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

  it("runs a check from a compiled entry point", async () => {
    const dir = await Deno.makeTempDir();
    const entry = `${dir}/main.ts`;
    const binary = `${dir}/check${Deno.build.os === "windows" ? ".exe" : ""}`;
    const module =
      new URL("../../../../extensions/ext-bundler-esbuild/src/source-check.ts", import.meta.url)
        .href;
    const supervisor =
      new URL("../../../../extensions/ext-bundler-esbuild/src/check-supervisor.js", import.meta.url)
        .href;
    const command = [Deno.execPath(), "eval", "console.log('compiled')"];
    await Deno.writeTextFile(
      entry,
      `
      import { runCheck, CHECK_SUPERVISOR_ARGUMENT } from ${JSON.stringify(module)};
      import { runCheckSupervisor } from ${JSON.stringify(supervisor)};
      if (Deno.args[0] === CHECK_SUPERVISOR_ARGUMENT) {
        await runCheckSupervisor(JSON.parse(Deno.args[1]));
        await new Promise(() => {});
      }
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

  it("lets a Node supervisor exit while its caller keeps the control pipe open", async () => {
    const source =
      `await (${runCheckSupervisor.toString()})([process.execPath, "--eval", "console.log('done')"]);`;
    const child = spawn("node", ["--input-type=module", "--eval", source], {
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    let output = "";
    let error = "";
    child.stdout!.on("data", (chunk) => output += chunk.toString());
    child.stderr!.on("data", (chunk) => error += chunk.toString());
    child.stdio[3]!.on("data", () => {});
    child.stdin!.end();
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
      assertEquals(output, "done\n");
    } finally {
      clearTimeout(timeout);
      child.stdio[3]!.destroy();
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });

  it("keeps output and exit status through the supervisor", async () => {
    const command = [Deno.execPath(), "eval", "console.log('done')"];
    assertEquals(await runCheck({ command, args: [], size: 0, output: true }), "done\n");
  });
});
