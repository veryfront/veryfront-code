/** Small subprocess fixtures for source-check lifetime ownership. */
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import process from "node:process";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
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

describe("compiled source check lifetime", () => {
  it("ends a check when its compiled caller exits abruptly", async () => {
    if (Deno.build.os === "windows") return;
    const dir = await makeTempDir();
    const entry = `${dir}/main.ts`;
    const binary = `${dir}/caller`;
    const pidFile = `${dir}/pid`;
    const scratch = `${dir}/scratch`;
    await Deno.mkdir(scratch);
    const module = new URL(
      "../../../../extensions/ext-bundler-esbuild/src/source-check.ts",
      import.meta.url,
    ).href;
    const command = [
      ...DENO_EVAL,
      `Deno.writeTextFileSync(${
        JSON.stringify(pidFile)
      }, String(Deno.pid)); setInterval(() => {}, 1000);`,
    ];
    await Deno.writeTextFile(
      entry,
      `
      import { runCheck } from ${JSON.stringify(module)};
      if (Deno.args[0] === "cancel") {
        const controller = new AbortController();
        const result = runCheck({command: ${
        JSON.stringify(command)
      }, args: [], code: "small", size: 5, signal: controller.signal});
        let started = false;
        for (let attempt = 0; attempt < 250; attempt++) {
          try { await Deno.stat(${JSON.stringify(pidFile)}); started = true; break; }
          catch { await new Promise(resolve => setTimeout(resolve, 20)); }
        }
        if (!started) throw new Error("check did not start");
        controller.abort(new Error("cancelled"));
        try { await result; throw new Error("cancellation did not reject"); }
        catch (error) { if (error.message !== "cancelled") throw error; }
        console.log("cancelled");
      } else if (Deno.args[0] === "echo") {
        console.log("application entry");
        console.log(await runCheck({command: ${
        JSON.stringify([
          ...DENO_EVAL,
          "console.log(await new Response(Deno.stdin.readable).text())",
        ])
      }, args: [], code: "héllo", size: 5, output: true}));
      } else {
        void runCheck({command: ${JSON.stringify(command)}, args: [], code: "small", size: 5});
        setInterval(() => {}, 1000);
      }
    `,
    );
    let caller: Deno.ChildProcess | undefined;
    let pid = 0;
    try {
      const built = await new Deno.Command(Deno.execPath(), {
        args: ["compile", "--no-config", "--no-check", "--allow-all", "--output", binary, entry],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(built.success, new TextDecoder().decode(built.stderr));
      const echoed = await new Deno.Command(binary, { args: ["echo"], env: { TMPDIR: scratch } })
        .output();
      assert(echoed.success, new TextDecoder().decode(echoed.stderr));
      assertEquals(new TextDecoder().decode(echoed.stdout), "application entry\nhéllo\n\n");
      const cancelled = await new Deno.Command(binary, {
        args: ["cancel"],
        env: { TMPDIR: scratch },
      }).output();
      assert(cancelled.success, new TextDecoder().decode(cancelled.stderr));
      assertEquals(new TextDecoder().decode(cancelled.stdout), "cancelled\n");
      pid = Number(await Deno.readTextFile(pidFile));
      assert(await until(() => !alive(pid)), "cancelled check was not reaped");
      await Deno.remove(pidFile);
      caller = new Deno.Command(binary, {
        stdout: "null",
        stderr: "null",
        env: { TMPDIR: scratch },
      }).spawn();
      assert(
        await until(async () => {
          try {
            pid = Number(await Deno.readTextFile(pidFile));
            return pid > 0;
          } catch {
            return false;
          }
        }),
        "check did not start",
      );
      caller.kill("SIGKILL");
      await caller.status;
      caller = undefined;
      assert(await until(() => !alive(pid)), "check outlived its compiled caller");
      assert(
        await until(async () => {
          const entries = [];
          for await (const entry of Deno.readDir(scratch)) entries.push(entry.name);
          // Deno also keeps its own compiled executable cache in TMPDIR.
          return entries.every((name) => !name.startsWith("veryfront-check-"));
        }),
        "private check input was not removed",
      );
    } finally {
      if (caller) {
        caller.kill("SIGKILL");
        await caller.status;
      }
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
      await Deno.remove(dir, { recursive: true });
    }
  });
});
