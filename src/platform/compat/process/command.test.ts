import "#veryfront/schemas/_test-setup.ts";
import { requestContextStore } from "#veryfront/utils/logger/request-context.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { exists, makeTempDir, remove, writeTextFile } from "../fs.ts";
import { deleteEnv, execPath, getEnv, getOsType, runCommand, setEnv } from "../process.ts";
import { isDeno } from "../runtime.ts";
import {
  buildWindowsTaskkillArgs,
  type CommandOptions,
  createBunProbeRunner,
  createDenoProbeRunner,
  createNodeProbeRunner,
  processHasVerifiablyExited,
  type ProcessStateHost,
  type SyncProbeRunner,
} from "./command.ts";

function runtimeEvalArgs(source: string): string[] {
  return isDeno ? ["eval", source] : ["-e", source];
}

function detachedDescendantParentScript(): string {
  const descendantSource = isDeno
    ? 'setTimeout(() => console.log("escaped-descendant"), 800);'
    : 'setTimeout(() => process.stdout.write("escaped-descendant"), 800);';
  if (isDeno) {
    return `
      const deno = globalThis["Deno"];
      const child = new deno.Command(deno.execPath(), {
        args: ["eval", ${JSON.stringify(descendantSource)}],
        detached: true,
        stdin: "null",
        stdout: "inherit",
        stderr: "inherit",
      }).spawn();
      child.unref();
      setInterval(() => {}, 1_000);
    `;
  }
  return `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendantSource)}], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.unref();
    setInterval(() => {}, 1_000);
  `;
}

function normalizeNewlines(output: string | undefined): string | undefined {
  return output?.replaceAll("\r\n", "\n");
}

/**
 * Exits 0 at once while a process outside its process group keeps the capture
 * pipes open: the shape of a pipe write end leaked into an unrelated process.
 *
 * With `holderWrites`, the parent writes its own output first, then the
 * holder writes to the pipes every 50ms until `untilEpochMs`, and the parent
 * exits only after the holder created `readyPath` following its first write.
 * The holder is then provably holding and writing to the pipes when the
 * command exits, however long it took to start.
 */
function exitedParentWithForeignPipeHolderScript(
  holderLifetimeMs: number,
  holderWrites?: { untilEpochMs: number; readyPath: string },
  useDeno = isDeno,
): string {
  const readyPath = holderWrites?.readyPath;
  const writeHolderOutput = useDeno
    ? 'console.log("holder-output");'
    : 'process.stdout.write("holder-output\\n");';
  let signalReady = "";
  if (readyPath !== undefined) {
    signalReady = useDeno
      ? `globalThis["Deno"].writeTextFileSync(${JSON.stringify(readyPath)}, "");`
      : `require("node:fs").writeFileSync(${JSON.stringify(readyPath)}, "");`;
  }
  const holderSource = holderWrites === undefined ? `setTimeout(() => {}, ${holderLifetimeMs});` : `
    ${writeHolderOutput}
    ${signalReady}
    const writing = setInterval(() => {
      if (Date.now() >= ${holderWrites.untilEpochMs}) return clearInterval(writing);
      ${writeHolderOutput}
    }, 50);
    setTimeout(() => {}, ${holderLifetimeMs});
  `;
  let waitForReady = "";
  if (readyPath !== undefined) {
    waitForReady = useDeno
      ? `
      while (true) {
        try {
          deno.statSync(${JSON.stringify(readyPath)});
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
    `
      : `
      const { existsSync } = require("node:fs");
      while (!existsSync(${JSON.stringify(readyPath)})) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    `;
  }
  if (useDeno) {
    return `
      const deno = globalThis["Deno"];
      console.log("parent-output");
      const holder = new deno.Command(deno.execPath(), {
        args: ["eval", ${JSON.stringify(holderSource)}],
        detached: true,
        stdin: "null",
        stdout: "inherit",
        stderr: "inherit",
      }).spawn();
      holder.unref();
      ${waitForReady}
      deno.exit(0);
    `;
  }
  return `
    (async () => {
      const { spawn } = require("node:child_process");
      await new Promise((resolve) => process.stdout.write("parent-output\\n", resolve));
      const holder = spawn(process.execPath, ["-e", ${JSON.stringify(holderSource)}], {
        detached: true,
        stdio: ["ignore", "inherit", "inherit"],
      });
      holder.unref();
      ${waitForReady}
      process.exit(0);
    })();
  `;
}

describe("runCommand", () => {
  it("runs shell command strings through the native shell", async () => {
    const result = await runCommand("echo shell-works && echo shell-stderr >&2", {
      shell: true,
      capture: true,
    });

    assertEquals(result.success, true);
    assertEquals(normalizeNewlines(result.stdout), "shell-works\n");
    assertEquals(normalizeNewlines(result.stderr), "shell-stderr\n");
  });

  it("preserves shell command arguments with spaces and metacharacters", async () => {
    const result = await runCommand("deno", {
      shell: true,
      capture: true,
      args: [
        "eval",
        "console.log(JSON.stringify(Deno.args))",
        "value with spaces",
        "literal ; & | $ * chars",
      ],
    });

    assertEquals(result.success, true);
    assertEquals(
      result.stdout?.trim(),
      JSON.stringify(["value with spaces", "literal ; & | $ * chars"]),
    );
  });

  it("clears inherited environment variables", async () => {
    const inheritedKey = "VERYFRONT_RUN_COMMAND_INHERITED";
    const explicitKey = "VERYFRONT_RUN_COMMAND_EXPLICIT";
    setEnv(inheritedKey, "must-not-leak");

    try {
      const path = getEnv("PATH");
      const result = await runCommand("env", {
        capture: true,
        clearEnv: true,
        env: {
          ...(path ? { PATH: path } : {}),
          [explicitKey]: "available",
        },
      });

      assertEquals(result.success, true);
      assertEquals(result.stdout?.includes(`${explicitKey}=available`), true);
      assertEquals(result.stdout?.includes(`${inheritedKey}=`), false);
    } finally {
      deleteEnv(inheritedKey);
    }
  });

  it("keeps inherited environment variables when adding an explicit value", async () => {
    const explicitKey = "VERYFRONT_RUN_COMMAND_EXPLICIT_MERGE";
    const inheritedPath = getEnv("PATH");
    assertEquals(typeof inheritedPath, "string");

    const result = await runCommand("env", {
      capture: true,
      env: { [explicitKey]: "available" },
    });

    assertEquals(result.success, true);
    assertEquals(result.stdout?.includes(`PATH=${inheritedPath}`), true);
    assertEquals(result.stdout?.includes(`${explicitKey}=available`), true);
  });

  it("honors shell execution across runtimes", async () => {
    const result = await runCommand("echo shell-ok", {
      capture: true,
      shell: true,
    });

    assertEquals(result.success, true);
    assertEquals(result.stdout?.trim(), "shell-ok");
  });

  it("decodes captured UTF-8 after joining runtime output chunks", async () => {
    const script = isDeno
      ? "for (const byte of [0xe2, 0x82, 0xac]) await globalThis['Deno']['stdout'].write(Uint8Array.of(byte));"
      : "for (const byte of [0xe2, 0x82, 0xac]) process.stdout.write(Uint8Array.of(byte));";
    const result = await runCommand(execPath(), {
      args: isDeno ? ["eval", script] : ["-e", script],
      capture: true,
    });

    assertEquals(result.success, true);
    assertEquals(result.stdout, "€");
  });

  it("terminates capture when combined output exceeds its byte budget", async () => {
    const script = isDeno
      ? 'await globalThis["Deno"]["stdout"].write(new TextEncoder().encode("x".repeat(4096)));'
      : 'process.stdout.write("x".repeat(4096));';
    const result = await runCommand(execPath(), {
      args: isDeno ? ["eval", script] : ["-e", script],
      capture: true,
      maxOutputBytes: 128,
    });

    assertEquals(result.success, false);
    assertEquals(result.code, 125);
    assertEquals(result.outputTruncated, true);
    assertEquals(result.stdout?.length, 128);
    assertEquals(result.stderr?.includes("exceeded 128 bytes"), true);
  });

  it("rejects invalid capture budgets before spawning", async () => {
    await assertRejects(
      () => runCommand("echo", { maxOutputBytes: 0 }),
      RangeError,
      "positive safe integer",
    );
  });

  it("rejects invalid process-tree ownership flags before spawning", async () => {
    await assertRejects(
      () =>
        runCommand("veryfront-command-that-must-not-be-resolved", {
          terminateProcessTreeOnExit: "yes" as unknown as boolean,
        }),
      TypeError,
      "terminateProcessTreeOnExit",
    );
  });

  it("preserves legacy timeout defaulting and fractional normalization", async () => {
    for (const timeoutMs of [-1, 0, 0.5, Number.NaN]) {
      const result = await runCommand("echo", {
        args: ["no-timeout"],
        capture: true,
        timeoutMs,
      });
      assertEquals(result.success, true);
      assertEquals(result.stdout?.trim(), "no-timeout");
    }

    const longTimerScript = isDeno
      ? 'await new Promise((resolve) => setTimeout(resolve, 20)); console.log("clamped");'
      : 'setTimeout(() => process.stdout.write("clamped"), 20);';
    for (const timeoutMs of [2_147_483_648, Number.POSITIVE_INFINITY]) {
      const result = await runCommand(execPath(), {
        args: runtimeEvalArgs(longTimerScript),
        capture: true,
        timeoutMs,
      });
      assertEquals(result.success, true);
      assertEquals(result.stdout?.trim(), "clamped");
    }

    const timed = await runCommand("sh", {
      args: ["-c", "sleep 1"],
      capture: true,
      timeoutMs: 25.9,
    });
    assertEquals(timed.code, 124);
    assertEquals(timed.stderr?.includes("25ms"), true);
  });

  it("builds bounded Windows taskkill tree commands", () => {
    assertEquals(buildWindowsTaskkillArgs(42, false), ["/PID", "42", "/T"]);
    assertEquals(buildWindowsTaskkillArgs(42, true), ["/PID", "42", "/T", "/F"]);
    assertThrows(
      () => buildWindowsTaskkillArgs(0, true),
      RangeError,
      "positive safe integer",
    );
  });

  it("does not spawn work for an already-aborted command", async () => {
    const controller = new AbortController();
    controller.abort();
    const options: CommandOptions & { signal: AbortSignal } = {
      args: isDeno
        ? ["eval", "await new Promise((resolve) => setTimeout(resolve, 10_000));"]
        : ["-e", "setTimeout(() => {}, 10_000)"],
      capture: true,
      signal: controller.signal,
      timeoutMs: 100,
    };

    const result = await runCommand(execPath(), options);

    assertEquals(result.success, false);
    assertEquals(result.code, 130);
    assertEquals(result.stderr?.includes("aborted"), true);
  });

  it("rejects invalid abort signals before resolving the executable", async () => {
    await assertRejects(
      () =>
        runCommand("veryfront-command-that-must-not-be-resolved", {
          signal: { aborted: false } as AbortSignal,
        }),
      TypeError,
      "AbortSignal",
    );
  });

  it("terminates descendants when a command times out", async () => {
    if (getOsType() === "windows") return;

    const result = await runCommand("sh", {
      args: ["-c", "(trap '' TERM; sleep 1; printf descendant-survived) & wait"],
      capture: true,
      timeoutMs: 25,
    });

    assertEquals(result.code, 124);
    assertEquals(result.stdout?.includes("descendant-survived"), false);
  });

  it("retains force-kill escalation after the timed-out parent exits", async () => {
    if (getOsType() === "windows") return;

    const directory = await makeTempDir({ prefix: "veryfront-command-tree-" });
    const survivorMarker = `${directory}/descendant-survived`;
    try {
      const result = await runCommand("sh", {
        args: [
          "-c",
          [
            "(trap '' TERM; sleep 0.6; printf survived > \"$1\") >/dev/null 2>&1 &",
            "trap 'exit 0' TERM",
            "wait",
          ].join("\n"),
          "sh",
          survivorMarker,
        ],
        capture: true,
        timeoutMs: 25,
      });

      assertEquals(result.code, 124);
      await new Promise<void>((resolve) => setTimeout(resolve, 700));
      assertEquals(await exists(survivorMarker), false);
    } finally {
      await remove(directory, { recursive: true });
    }
  });

  it("optionally terminates background descendants after a successful parent exit", async () => {
    if (getOsType() === "windows") return;

    const directory = await makeTempDir({ prefix: "veryfront-command-owned-tree-" });
    const survivorMarker = `${directory}/descendant-survived`;
    try {
      const result = await runCommand("sh", {
        args: [
          "-c",
          '(sleep 0.4; printf survived > "$1") >/dev/null 2>&1 & exit 0',
          "sh",
          survivorMarker,
        ],
        capture: true,
        terminateProcessTreeOnExit: true,
      });

      assertEquals(result.code, 0);
      await new Promise<void>((resolve) => setTimeout(resolve, 600));
      assertEquals(await exists(survivorMarker), false);
    } finally {
      await remove(directory, { recursive: true });
    }
  });

  it("terminates descendants when an in-flight command is aborted", async () => {
    if (getOsType() === "windows") return;

    const controller = new AbortController();
    const pending = runCommand("sh", {
      args: ["-c", "(sleep 1; printf descendant-survived) & wait"],
      capture: true,
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    setTimeout(() => controller.abort(), 25);

    const result = await pending;

    assertEquals(result.code, 130);
    assertEquals(result.stdout?.includes("descendant-survived"), false);
  });

  it("reports truncated output when timeout wins the termination race", async () => {
    if (getOsType() === "windows") return;

    const directory = await makeTempDir({ prefix: "veryfront-command-ready-" });
    const readyMarker = `${directory}/ready`;
    const payload = "x".repeat(1_024);
    try {
      const pending = runCommand("sh", {
        args: [
          "-c",
          `trap 'printf ${payload}; exit 0' TERM; : > "$READY_MARKER"; while :; do :; done`,
        ],
        capture: true,
        env: { READY_MARKER: readyMarker },
        maxOutputBytes: 128,
        timeoutMs: 25,
      });

      const readinessDeadline = performance.now() + 5_000;
      // Keep the timer callback blocked until the shell has installed its
      // output-producing TERM trap, even when startup is delayed under load.
      while (true) {
        try {
          Deno.statSync(readyMarker);
          break;
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
          if (performance.now() >= readinessDeadline) {
            throw new Error("Timed out waiting for the command fixture to become ready");
          }
        }
      }

      const result = await pending;

      assertEquals(result.code, 124);
      assertEquals(result.stdout?.length, 128);
      assertEquals(result.outputTruncated, true);
    } finally {
      await remove(directory, { recursive: true });
    }
  });

  it("does not time out a finished command for time its own event loop was blocked", async () => {
    if (getOsType() === "windows") return;

    // A synchronous spawn elsewhere on this thread can block the loop for
    // seconds. The command below exits within milliseconds; its exit and its
    // expired deadline are then both waiting when the loop resumes.
    const pending = runCommand("sh", {
      args: ["-c", "echo finished"],
      capture: true,
      timeoutMs: 300,
    });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
    const result = await pending;

    assertEquals(result.code, 0, result.stderr);
    assertEquals(result.stdout, "finished\n");
  });

  it("still times out a running command after its event loop was blocked past the deadline", async () => {
    if (getOsType() === "windows") return;

    const startedAt = performance.now();
    const pending = runCommand("sleep", { args: ["30"], capture: true, timeoutMs: 200 });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
    const result = await pending;

    assertEquals(result.code, 124);
    assertEquals(performance.now() - startedAt < 3_000, true);
  });

  it("times out a command that is still running when a late deadline callback observes it", async () => {
    if (getOsType() === "windows") return;

    // The command runs until the release file appears. A timer due after the
    // deadline creates it, so when the blocked loop resumes the deadline
    // callback runs first, against a live command, and the command would then
    // finish well inside any grace period that callback granted.
    const dir = await makeTempDir({ prefix: "vf-command-late-deadline-" });
    const started = `${dir}/started`;
    const release = `${dir}/release`;
    try {
      const pending = runCommand("sh", {
        args: [
          "-c",
          'touch "$1"; while [ ! -e "$2" ]; do sleep 0.02; done',
          "sh",
          started,
          release,
        ],
        capture: true,
        timeoutMs: 300,
      });
      while (!(await exists(started))) await new Promise((resolve) => setTimeout(resolve, 5));
      let released: Promise<void> | undefined;
      setTimeout(() => {
        released = writeTextFile(release, "");
      }, 600);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
      const result = await pending;
      await released;

      assertEquals(result.code, 124);
    } finally {
      await remove(dir, { recursive: true });
    }
  });

  it("still times out a running command while its event loop keeps stalling", async () => {
    if (getOsType() === "windows") return;

    // Every deadline callback runs late. Deferring each one would let a loop
    // that never runs on schedule postpone the deadline until the command ends.
    let stalling = true;
    const stall = () => {
      if (!stalling) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      setTimeout(stall, 0);
    };
    const startedAt = performance.now();
    const pending = runCommand("sleep", { args: ["4"], capture: true, timeoutMs: 300 });
    setTimeout(stall, 0);
    try {
      const result = await pending;
      const elapsedMs = performance.now() - startedAt;

      assertEquals(result.code, 124);
      assertEquals(elapsedMs < 3_000, true, `returned after ${elapsedMs}ms`);
    } finally {
      stalling = false;
    }
  });

  it("reports the exit of a command whose capture pipes an unrelated process still holds", async () => {
    // Deno creates stdio pipes without an atomic close-on-exec on macOS, so a
    // child that another thread spawns in that window inherits the write ends
    // and withholds end-of-file for its own lifetime. The command has exited;
    // its deadline bounds the command, not that stranger.
    if (getOsType() === "windows" || !isDeno) return;

    const startedAt = performance.now();
    const result = await runCommand(execPath(), {
      args: runtimeEvalArgs(exitedParentWithForeignPipeHolderScript(4_000)),
      capture: true,
      timeoutMs: 2_000,
    });
    const elapsedMs = performance.now() - startedAt;

    assertEquals(result.code, 0, result.stderr);
    assertEquals(result.success, true);
    assertEquals(result.stdout, "parent-output\n");
    assertEquals(elapsedMs < 2_000, true, `returned after ${elapsedMs}ms`);
  });

  it("reports a timely exit when draining held capture pipes crosses the deadline", async () => {
    if (getOsType() === "windows" || !isDeno) return;

    // The command exits as soon as the holder is writing, well before its
    // deadline. The holder keeps writing past the deadline, so the capture
    // cannot be released as idle until after the deadline has fired.
    const dir = await makeTempDir({ prefix: "vf-command-drain-deadline-" });
    try {
      const startedAt = performance.now();
      // Use the existing lightweight Node fixture while exercising Deno's adapter.
      // Cold Deno eval startup belongs to neither the pipe drain nor its deadline.
      const result = await runCommand("node", {
        args: [
          "-e",
          exitedParentWithForeignPipeHolderScript(6_000, {
            untilEpochMs: Date.now() + 2_500,
            readyPath: `${dir}/holder-ready`,
          }, false),
        ],
        capture: true,
        timeoutMs: 1_500,
      });
      const elapsedMs = performance.now() - startedAt;

      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.success, true);
      assertEquals(
        result.stdout?.startsWith("parent-output\nholder-output\n"),
        true,
        result.stdout,
      );
      assertEquals(elapsedMs >= 1_500, true, `returned after ${elapsedMs}ms`);
      assertEquals(elapsedMs < 4_000, true, `returned after ${elapsedMs}ms`);
    } finally {
      await remove(dir, { recursive: true });
    }
  });

  it("returns once a command exits when an unrelated process holds its capture pipes and no deadline is set", async () => {
    if (getOsType() === "windows" || !isDeno) return;

    const startedAt = performance.now();
    const result = await runCommand(execPath(), {
      args: runtimeEvalArgs(exitedParentWithForeignPipeHolderScript(4_000)),
      capture: true,
    });
    const elapsedMs = performance.now() - startedAt;

    assertEquals(result.code, 0, result.stderr);
    assertEquals(result.stdout, "parent-output\n");
    assertEquals(elapsedMs < 3_000, true, `returned after ${elapsedMs}ms`);
  });

  it("keeps capturing a background descendant in the command's own process group after the parent exits", async () => {
    if (getOsType() === "windows") return;

    const result = await runCommand("sh", {
      args: ["-c", "(sleep 0.7; echo late) & echo early"],
      capture: true,
    });

    assertEquals(result.code, 0);
    assertEquals(result.stdout, "early\nlate\n");
  });

  it("captures all output a command buffered before it exited", async () => {
    if (getOsType() === "windows") return;

    // Larger than one pipe read, smaller than the pipe buffer: the bytes sit
    // in the kernel when the exit is observed.
    const result = await runCommand("sh", {
      args: ["-c", "head -c 60000 /dev/zero | tr '\\0' x"],
      capture: true,
    });

    assertEquals(result.code, 0);
    assertEquals(result.stdout?.length, 60_000);
  });

  it("reads the output an exited command left in its pipes before releasing the capture", async () => {
    if (getOsType() === "windows" || !isDeno) return;

    // An exited command's capture is released after two checks, 100ms apart,
    // saw nothing arrive. This test makes both checks run before the event
    // loop has read the pipes once, which is what a thread held up by
    // synchronous spawns does under load. Each step below holds the thread
    // without letting the loop poll for I/O:
    //
    // 1. The command writes and exits while the thread is held.
    // 2. Immediates keep the loop turning without an I/O poll. The exit is
    //    observed and the release checks start, with the output still unread.
    // 3. A timer queued behind the release check holds the thread for longer
    //    than the check interval, so the second check is due in the same
    //    timer phase as the first, ahead of that iteration's reads.
    //
    // If a step does not land (the command is slow to exit, say), the capture
    // ends at end-of-file as usual and the test still passes.
    const holdThread = (ms: number) =>
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const immediate = () => new Promise<void>((resolve) => setImmediate(() => resolve()));

    const pending = runCommand("sh", {
      args: ["-c", "echo captured; echo diagnostic >&2"],
      capture: true,
    });
    holdThread(400);

    let holds = 3;
    let holder: ReturnType<typeof setInterval> | undefined;
    try {
      // Keep immediates queued through both timer/immediate confirmation
      // turns too. They can finish before either pipe has been polled.
      for (let turn = 0; turn < 16; turn++) {
        await immediate();
        // Same interval as the release check, armed after it: the two share
        // a timer list, and the holder runs right after each check.
        if (turn === 3) {
          holder = setInterval(() => {
            holdThread(130);
            holds -= 1;
            if (holds === 0) clearInterval(holder);
          }, 100);
        }
        holdThread(40);
      }

      const result = await pending;

      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.stdout, "captured\n");
      assertEquals(result.stderr, "diagnostic\n");
    } finally {
      clearInterval(holder);
    }
  });

  it("bounds return latency when a detached POSIX descendant retains capture pipes", async () => {
    if (getOsType() === "windows") return;

    const startedAt = performance.now();
    const result = await runCommand(execPath(), {
      args: runtimeEvalArgs(detachedDescendantParentScript()),
      capture: true,
      timeoutMs: 25,
    });
    const elapsedMs = performance.now() - startedAt;

    assertEquals(result.code, 124);
    assertEquals(result.stdout?.includes("escaped-descendant"), false);
    assertEquals(elapsedMs < 600, true);
  });
});

/** A host whose signal-0 probe succeeds, or throws an error with `killCode`. */
function fakeProcessStateHost(
  platform: string,
  killCode?: string,
): ProcessStateHost {
  return {
    platform: platform as ProcessStateHost["platform"],
    kill: () => {
      if (killCode !== undefined) throw Object.assign(new Error(killCode), { code: killCode });
      return true;
    },
  };
}

function recordingProbe(output: string | undefined): {
  runProbe: SyncProbeRunner;
  calls: Array<[string, string[]]>;
} {
  const calls: Array<[string, string[]]> = [];
  return {
    calls,
    runProbe: (cmd, args) => {
      calls.push([cmd, args]);
      return output;
    },
  };
}

describe("processHasVerifiablyExited", () => {
  const notWindows = () => false;

  it("never reports an exit on Windows or for an invalid pid", () => {
    const { runProbe, calls } = recordingProbe("1 (x) Z");
    const host = () => fakeProcessStateHost("linux");
    assertEquals(processHasVerifiablyExited(42, runProbe, host, () => true), false);
    for (const pid of [undefined, 0, -1, 1.5, Number.NaN]) {
      assertEquals(processHasVerifiablyExited(pid, runProbe, host, notWindows), false);
    }
    assertEquals(calls, []);
  });

  it("reports a running process when no host process can be inspected", () => {
    const { runProbe, calls } = recordingProbe("1 (x) Z");
    assertEquals(processHasVerifiablyExited(42, runProbe, () => null, notWindows), false);
    assertEquals(calls, []);
  });

  it("reports an exit only when signal 0 finds no such process", () => {
    const { runProbe, calls } = recordingProbe("1 (x) Z");
    assertEquals(
      processHasVerifiablyExited(
        42,
        runProbe,
        () => fakeProcessStateHost("linux", "ESRCH"),
        notWindows,
      ),
      true,
    );
    assertEquals(
      processHasVerifiablyExited(
        42,
        runProbe,
        () => fakeProcessStateHost("linux", "EPERM"),
        notWindows,
      ),
      false,
    );
    assertEquals(calls, []);
  });

  it("reads the Linux process state after the last parenthesis of /proc/<pid>/stat", () => {
    const host = () => fakeProcessStateHost("linux");
    const zombie = recordingProbe("42 (odd) name) Z 1 42");
    assertEquals(processHasVerifiablyExited(42, zombie.runProbe, host, notWindows), true);
    assertEquals(zombie.calls, [["cat", ["/proc/42/stat"]]]);

    for (const stat of ["42 (Z) S 1 42", "42 no-parenthesis Z", "", undefined]) {
      const probe = recordingProbe(stat);
      assertEquals(processHasVerifiablyExited(42, probe.runProbe, host, notWindows), false);
    }
  });

  it("reads the process state from ps on other POSIX platforms", () => {
    const host = () => fakeProcessStateHost("darwin");
    const zombie = recordingProbe(" Z+\n");
    assertEquals(processHasVerifiablyExited(42, zombie.runProbe, host, notWindows), true);
    assertEquals(zombie.calls, [["ps", ["-o", "stat=", "-p", "42"]]]);

    for (const stat of ["S+\n", "", undefined]) {
      const probe = recordingProbe(stat);
      assertEquals(processHasVerifiablyExited(42, probe.runProbe, host, notWindows), false);
    }
  });

  it("reports a running process when the state probe cannot run", () => {
    const throwingProbe: SyncProbeRunner = () => {
      throw new Error("probe unavailable");
    };
    for (const platform of ["linux", "darwin"]) {
      assertEquals(
        processHasVerifiablyExited(
          42,
          throwingProbe,
          () => fakeProcessStateHost(platform),
          notWindows,
        ),
        false,
      );
    }
  });
});

describe("process-state probe runners", () => {
  const encoder = new TextEncoder();

  it("runs a Deno probe and returns stdout only on success", () => {
    const seen: Array<{ cmd: string; options: unknown }> = [];
    let success = true;
    const fakeDeno = {
      Command: class {
        constructor(cmd: string, options: unknown) {
          seen.push({ cmd, options });
        }
        outputSync() {
          return { success, stdout: encoder.encode("Z+") };
        }
      },
    } as unknown as Pick<typeof Deno, "Command">;
    const runProbe = createDenoProbeRunner(fakeDeno);

    assertEquals(runProbe("ps", ["-o", "stat="]), "Z+");
    assertEquals(seen, [{
      cmd: "ps",
      options: { args: ["-o", "stat="], stdin: "null", stdout: "piped", stderr: "null" },
    }]);
    success = false;
    assertEquals(runProbe("ps", ["-o", "stat="]), undefined);
  });

  it("runs a Bun probe and returns stdout only on a zero exit with output", () => {
    const seen: unknown[] = [];
    let result: { exitCode: number | null; stdout?: Uint8Array } = {
      exitCode: 0,
      stdout: encoder.encode("Z"),
    };
    const runProbe = createBunProbeRunner({
      spawnSync: (options) => {
        seen.push(options);
        return result;
      },
    });

    assertEquals(runProbe("cat", ["/proc/1/stat"]), "Z");
    assertEquals(seen, [{
      cmd: ["cat", "/proc/1/stat"],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    }]);
    result = { exitCode: 1, stdout: encoder.encode("Z") };
    assertEquals(runProbe("cat", ["/proc/1/stat"]), undefined);
    result = { exitCode: 0 };
    assertEquals(runProbe("cat", ["/proc/1/stat"]), undefined);
  });

  it("reports nothing from a Bun runtime without spawnSync", () => {
    assertEquals(createBunProbeRunner({})("ps", []), undefined);
  });

  it("runs a Node probe and returns stdout only on a zero exit", () => {
    const seen: unknown[] = [];
    let status: number | null = 0;
    const runProbe = createNodeProbeRunner((cmd, args, options) => {
      seen.push({ cmd, args, options });
      return { status, stdout: "Z" };
    });

    assertEquals(runProbe("ps", ["-p", "1"]), "Z");
    assertEquals(seen, [{
      cmd: "ps",
      args: ["-p", "1"],
      options: { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    }]);
    status = 1;
    assertEquals(runProbe("ps", ["-p", "1"]), undefined);
    status = null;
    assertEquals(runProbe("ps", ["-p", "1"]), undefined);
  });
});

describe("captured command logger context independence", () => {
  it("drains successful commands without consulting mutable logger context methods", async () => {
    const original = requestContextStore.getStore;
    try {
      requestContextStore.getStore = () => {
        throw new Error("project replaced logger context lookup");
      };
      const result = await runCommand(execPath(), {
        args: runtimeEvalArgs('console.log("drained")'),
        capture: true,
      });
      assertEquals(result.code, 0);
      assertEquals(result.stdout?.trim(), "drained");
    } finally {
      requestContextStore.getStore = original;
    }
  });
});
