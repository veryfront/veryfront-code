/** Run one check and stop it when its caller closes the input pipe. */
/** @param {readonly string[]} command @param {number} inputBytes @param {number} callerPid */
export async function runCheckSupervisor(command, inputBytes = 0, callerPid = 0) {
  const { spawn } = await import("node:child_process");
  const { default: process } = await import("node:process");
  const child = spawn(command[0], command.slice(1), {
    stdio: ["pipe", "pipe", 2],
    windowsHide: true,
  });
  const stop = () => child.kill("SIGKILL");
  // EOF may be queued behind unread source while compiler input is blocked.
  // Capture the caller before startup, and observe it independently of that stream.
  const parentPid = callerPid || process.ppid;
  const parentWatch = setInterval(() => {
    try {
      if (process.platform !== "win32" && process.ppid !== parentPid) return stop();
      process.kill(parentPid, 0);
    } catch (error) {
      if (error.code !== "EPERM") stop();
    }
  }, 100);
  child.once("close", () => clearInterval(parentWatch));
  child.stdin.on("error", () => {});
  let forwarded = Promise.resolve();
  const write = (chunk) =>
    new Promise((resolve, reject) => {
      process.stdout.write(chunk, (error) =>
        error
          ? reject(new Error("Unable to forward source check output.", { cause: error }))
          : resolve());
    });
  child.once("spawn", () => {
    forwarded = (async () => {
      await write(`${child.pid}\n`);
      for await (const chunk of child.stdout) await write(chunk);
    })();
    forwarded.catch(stop);
    if (inputBytes === 0) child.stdin.end();
  });
  let pendingInput = 0;
  process.stdin.on("data", (chunk) => {
    const size = Math.min(inputBytes, chunk.length);
    inputBytes -= size;
    pendingInput += 1;
    if (
      size > 0 && !child.stdin.write(chunk.subarray(0, size), () => {
        pendingInput -= 1;
        if (inputBytes === 0 && pendingInput === 0) child.stdin.end();
      })
    ) {
      process.stdin.pause();
      child.stdin.once("drain", () => process.stdin.resume());
    }
  });
  // Input stays open after the source. EOF means the caller has gone away.
  process.stdin.on("end", stop);
  process.stdin.on("error", stop);
  process.stdin.resume();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  child.on("error", () => process.exit(1));
  child.on("close", (code, signal) => {
    forwarded.then(() => {
      if (signal === "SIGKILL" || signal === "SIGTERM") {
        process.removeListener(signal, stop);
        process.kill(process.pid, signal);
      } else process.exit(code ?? 1);
    }, () => process.exit(1));
  });
}
