/** Run one check and stop it when its caller closes the control pipe. */
/** @param {readonly string[]} command */
export async function runCheckSupervisor(command) {
  const { spawn } = await import("node:child_process");
  const { createReadStream, writeSync } = await import("node:fs");
  const { default: process } = await import("node:process");
  // Node's fs streams use a blocking read for this descriptor, which can keep
  // process.exit waiting. A socket uses the event loop instead of the fs pool.
  const control = (process.versions.deno || process.versions.bun)
    ? createReadStream(null, { fd: 3, autoClose: true })
    : new (await import("node:net")).Socket({ fd: 3, readable: true, writable: true });
  const child = spawn(command[0], command.slice(1), {
    stdio: [0, 1, 2],
    windowsHide: true,
  });
  const stop = () => child.kill("SIGKILL");
  child.once("spawn", () => {
    try {
      const ready = new TextEncoder().encode(`${child.pid}\n`);
      if (process.versions.deno || process.versions.bun) writeSync(3, ready);
      else control.write(ready);
    } catch {
      // The caller can disappear before the ready byte is sent.
      stop();
    }
  });
  // Only the caller holds the other end. This also closes after SIGKILL.
  control.on("end", stop);
  control.on("error", stop);
  control.resume();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  child.on("error", () => process.exit(1));
  child.on("exit", (code, signal) => {
    if (signal === "SIGKILL" || signal === "SIGTERM") {
      // Keep termination visible without reproducing compiler faults in this process.
      // Remove our cancellation listener so a relayed signal ends this process.
      process.removeListener(signal, stop);
      process.kill(process.pid, signal);
    } else process.exit(code ?? 1);
  });
}
