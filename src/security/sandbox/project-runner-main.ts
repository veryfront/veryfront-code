/**
 * Project runner entry point
 *
 * Runs one project's worker script in a process of its own. The host talks to
 * the worker over a socket instead of `postMessage`; this module only moves
 * messages between the two and holds no project state.
 *
 * It starts two ways: from source as this module, or from a compiled binary
 * that was started with the internal runner argument and calls
 * {@link runProjectRunner}.
 *
 * Start-up: the socket path is the last argument and a one-time token arrives
 * on stdin. The runner connects, presents the token, and waits for the host's
 * `start` message before it creates the worker. From then on it also reports
 * its resident memory and its CPU time to the host once a second.
 *
 * @module security/sandbox/project-runner-main
 */

import { cpuUsage } from "node:process";
import {
  encodeRunnerFrame,
  readRunnerFrames,
  RUNNER_USAGE_REPORT_INTERVAL_MS,
} from "./runner-frame-codec.ts";

/** Exit codes the host reports when a runner ends on its own. */
const EXIT_PROTOCOL = 64;
const EXIT_WORKER_FAILED = 70;

/** Longest start-up token the runner reads from stdin. */
const MAX_TOKEN_BYTES = 256;

async function readStartupToken(): Promise<string> {
  const buffer = new Uint8Array(MAX_TOKEN_BYTES + 1);
  let filled = 0;
  while (filled < buffer.byteLength) {
    const read = await Deno.stdin.read(buffer.subarray(filled));
    if (read === null) break;
    filled += read;
  }
  if (filled === 0 || filled > MAX_TOKEN_BYTES) Deno.exit(EXIT_PROTOCOL);
  return new TextDecoder().decode(buffer.subarray(0, filled));
}

async function writeAll(connection: Deno.Conn, bytes: Uint8Array): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    written += await connection.write(bytes.subarray(written));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function main(): Promise<void> {
  const socketPath = Deno.args.at(-1);
  if (!socketPath) Deno.exit(EXIT_PROTOCOL);
  const token = await readStartupToken();
  const connection = await Deno.connect({ transport: "unix", path: socketPath });

  // One writer at a time, in the order the worker produced the messages.
  let writes: Promise<void> = Promise.resolve();
  const send = (message: unknown): void => {
    let frame: Uint8Array;
    try {
      frame = encodeRunnerFrame(message);
    } catch {
      Deno.exit(EXIT_PROTOCOL);
    }
    writes = writes.then(() => writeAll(connection, frame)).catch(() => Deno.exit(EXIT_PROTOCOL));
  };
  send({ type: "hello", token });

  const frames = readRunnerFrames(connection);
  const first = await frames.next();
  const start = first.done ? undefined : first.value;
  if (
    !isRecord(start) || start.type !== "start" || !isRecord(start.permissions) ||
    !isRecord(start.bootstrap)
  ) {
    Deno.exit(EXIT_PROTOCOL);
  }

  // An array is a usage report: resident memory in bytes, then the CPU time
  // of the whole process in microseconds. Worker messages are always records,
  // and nothing else is forwarded, so the worker cannot send one.
  const reportUsage = (): void => {
    const cpu = cpuUsage();
    send([Deno.memoryUsage().rss, cpu.user + cpu.system]);
  };
  reportUsage();
  setInterval(reportUsage, RUNNER_USAGE_REPORT_INTERVAL_MS);

  const workerOptions = {
    type: "module",
    name: "project-worker",
    deno: { permissions: start.permissions },
  } as WorkerOptions;
  const worker = new Worker(import.meta.resolve("./worker-script.ts"), workerOptions);
  worker.onerror = (event) => {
    event.preventDefault();
    Deno.exit(EXIT_WORKER_FAILED);
  };

  const channel = new MessageChannel();
  channel.port1.onmessage = (event: MessageEvent) => {
    if (!isRecord(event.data)) Deno.exit(EXIT_PROTOCOL);
    send(event.data);
  };
  channel.port1.onmessageerror = () => Deno.exit(EXIT_PROTOCOL);
  // The runner has no writable directory for Deno's own Cache API.
  worker.postMessage(
    { ...start.bootstrap, cacheStorage: "memory", controlPort: channel.port2 },
    [channel.port2],
  );

  for await (const message of frames) channel.port1.postMessage(message);
  // The host closed the connection: nothing is left to serve.
  Deno.exit(0);
}

/**
 * Run the project runner in this process. The process exits when the host
 * closes the connection or the protocol is broken, so the promise never
 * resolves.
 */
export function runProjectRunner(): Promise<void> {
  return main().catch(() => Deno.exit(EXIT_PROTOCOL));
}

if (import.meta.main) await runProjectRunner();
