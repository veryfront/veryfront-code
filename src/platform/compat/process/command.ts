import { captureRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { dynamicImport } from "../dynamic-import.ts";
import {
  addAbortSignalListenerOnce,
  isAbortSignalAborted,
  isAbortSignalWithoutHooks,
  removeAbortSignalListener,
} from "../abort-signal.ts";
import { getDenoRuntime, isBun as IS_BUN, isDeno as IS_DENO } from "../runtime.ts";
import { env as getProcessEnvironment } from "./env.ts";
import {
  getNodeCompatibilityProcess,
  isWindowsPlatform,
  type RuntimeProcess,
  runtimeProcess,
} from "./runtime-process.ts";

export interface CommandResult {
  success: boolean;
  code: number;
  stdout?: string;
  stderr?: string;
  /** True when captured output exceeded the configured byte limit. */
  outputTruncated?: boolean;
}

export interface CommandOptions {
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Start from an empty environment before applying `env`. */
  clearEnv?: boolean;
  /** Capture stdout/stderr to return in result */
  capture?: boolean;
  /** Inherit stdio from parent process (shows output in terminal) */
  inherit?: boolean;
  /** Use shell to run the command (needed for .cmd files on Windows) */
  shell?: boolean;
  /**
   * Kill the command after this duration in milliseconds. Positive values are
   * floored to whole milliseconds and clamped to the portable timer maximum;
   * `undefined`, non-positive values, and NaN disable the timeout.
   */
  timeoutMs?: number;
  /** Terminate the command when the caller cancels. */
  signal?: AbortSignal;
  /**
   * Best-effort process-tree cleanup after the managed command settles.
   * Disabled by default so generic callers retain normal daemon/background
   * process behavior. Sandboxed or otherwise lifecycle-owning callers can
   * enable it to prevent ordinary descendants from outliving the command.
   */
  terminateProcessTreeOnExit?: boolean;
  /**
   * Maximum combined stdout and stderr bytes retained when `capture` is true.
   *
   * @default 16777216
   */
  maxOutputBytes?: number;
}

const COMMAND_TIMEOUT_EXIT_CODE = 124;
const COMMAND_OUTPUT_LIMIT_EXIT_CODE = 125;
const COMMAND_ABORT_EXIT_CODE = 130;
const FORCE_KILL_GRACE_MS = 250;
/**
 * How late a deadline callback may run before the event loop is taken to have
 * been blocked, and how long the deferred verdict then waits. See
 * `armDeadline`.
 */
const DEADLINE_STALL_TOLERANCE_MS = 100;
/**
 * How often an exited command's unfinished capture is re-examined. It is not a
 * deadline: a capture is released only by the evidence described on
 * `createExitedCaptureRelease`, and a command whose pipes reach end-of-file
 * never waits on it.
 */
const EXITED_CAPTURE_CHECK_MS = 100;
/**
 * How many complete event-loop iterations must deliver nothing before an
 * exited command's capture is taken to be drained. One iteration is enough to
 * read what the kernel holds; the second covers an iteration that deferred
 * part of a large batch of completed reads to the next.
 */
const EXITED_CAPTURE_DRAIN_ITERATIONS = 2;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_COMMAND_TIMEOUT_MS = 2_147_483_647;
const apply = Reflect.apply;
const uint8ArraySlice = Uint8Array.prototype.slice;

type TerminationReason = "abort" | "output-limit" | "timeout";
type TerminationSignal = "SIGKILL" | "SIGTERM";

interface BunCommandProcess {
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  pid: number;
  kill?: (signal?: string | number) => void;
  unref?: () => void;
}

interface BunCommandRuntime {
  spawn: (options: {
    cmd: string[];
    cwd?: string;
    detached?: boolean;
    env?: Record<string, string>;
    stdout?: "pipe" | "inherit" | "ignore";
    stderr?: "pipe" | "inherit" | "ignore";
  }) => BunCommandProcess;
  spawnSync?: (options: {
    cmd: string[];
    stdin?: "ignore";
    stdout?: "pipe";
    stderr?: "ignore";
  }) => { exitCode: number | null; stdout?: Uint8Array };
}

/** Runs a short read-only command to completion and returns its stdout. */
export type SyncProbeRunner = (cmd: string, args: string[]) => string | undefined;

/** The parts of the host process that a process-state probe reads. */
export type ProcessStateHost = Pick<RuntimeProcess, "kill" | "platform">;

/**
 * The part of `Deno.Command` a probe needs. Declared here because published
 * declarations resolve `Deno` to @deno/shim-deno, which lacks `Command`.
 */
export interface DenoProbeRuntime {
  Command: new (
    command: string,
    options: { args: string[]; stdin: "null"; stdout: "piped"; stderr: "null" },
  ) => { outputSync(): { success: boolean; stdout: Uint8Array } };
}

/** A probe runner that uses Deno's synchronous subprocess API. */
export function createDenoProbeRunner(deno: DenoProbeRuntime): SyncProbeRunner {
  return (probeCmd, probeArgs) => {
    const output = new deno.Command(probeCmd, {
      args: probeArgs,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).outputSync();
    return output.success ? new TextDecoder().decode(output.stdout) : undefined;
  };
}

/** A probe runner that uses `Bun.spawnSync`, when the runtime provides it. */
export function createBunProbeRunner(bun: Pick<BunCommandRuntime, "spawnSync">): SyncProbeRunner {
  return (probeCmd, probeArgs) => {
    const output = bun.spawnSync?.({
      cmd: [probeCmd, ...probeArgs],
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    return output?.exitCode === 0 && output.stdout
      ? new TextDecoder().decode(output.stdout)
      : undefined;
  };
}

/** A probe runner that uses Node's `child_process.spawnSync`. */
export function createNodeProbeRunner(
  spawnSync: (
    cmd: string,
    args: string[],
    options: {
      encoding: "utf8";
      stdio: ["ignore", "pipe", "ignore"];
      windowsHide: boolean;
    },
  ) => { status: number | null; stdout: string },
): SyncProbeRunner {
  return (probeCmd, probeArgs) => {
    const output = spawnSync(probeCmd, probeArgs, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    return output.status === 0 ? output.stdout : undefined;
  };
}

function createTerminationResult(
  reason: TerminationReason,
  detail: number,
  stdout?: string,
  stderr?: string,
  outputTruncated = reason === "output-limit",
): CommandResult {
  const message = reason === "timeout"
    ? `Command timed out after ${detail}ms`
    : reason === "output-limit"
    ? `Command output exceeded ${detail} bytes`
    : "Command aborted";
  return {
    success: false,
    code: reason === "timeout"
      ? COMMAND_TIMEOUT_EXIT_CODE
      : reason === "output-limit"
      ? COMMAND_OUTPUT_LIMIT_EXIT_CODE
      : COMMAND_ABORT_EXIT_CODE,
    stdout,
    stderr: `${stderr ?? ""}\n${message}`.trim(),
    outputTruncated: outputTruncated || undefined,
  };
}

function validateAbortSignal(signal: unknown): asserts signal is AbortSignal | undefined {
  if (signal === undefined) return;
  if (!isAbortSignalWithoutHooks(signal)) {
    throw new TypeError("signal must be an AbortSignal");
  }
}

function resolveCommandTimeoutMs(timeoutMs: unknown): number | undefined {
  if (typeof timeoutMs !== "number" || !(timeoutMs > 0)) return undefined;
  return Math.min(Math.floor(timeoutMs), MAX_COMMAND_TIMEOUT_MS);
}

/** @internal Exported so Windows tree-termination arguments can be tested on every host. */
export function buildWindowsTaskkillArgs(pid: number, force: boolean): string[] {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new RangeError("Windows taskkill pid must be a positive safe integer");
  }
  return ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])];
}

function tryDirectSignal(
  signalDirect: (signal: TerminationSignal) => void,
  signal: TerminationSignal,
): void {
  try {
    signalDirect(signal);
  } catch {
    // The target may have exited before taskkill failure became observable.
  }
}

function tryForceSettledProcessTree(
  signalTree: (signal: TerminationSignal) => void,
): void {
  try {
    signalTree("SIGKILL");
  } catch {
    // A settled command with no remaining descendants has no process group or
    // live direct handle. Cleanup is intentionally idempotent in that case.
  }
}

function signalWindowsTreeWithDeno(
  deno: typeof Deno,
  pid: number | undefined,
  force: boolean,
  signalDirect: (signal: TerminationSignal) => void,
): void {
  const signal = force ? "SIGKILL" : "SIGTERM";
  if (!Number.isSafeInteger(pid) || (pid ?? 0) <= 0) {
    tryDirectSignal(signalDirect, signal);
    return;
  }

  try {
    const taskkill = new deno.Command("taskkill", {
      args: buildWindowsTaskkillArgs(pid as number, force),
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).spawn();
    void taskkill.status.then((status) => {
      if (!status.success) tryDirectSignal(signalDirect, signal);
    }).catch(() => tryDirectSignal(signalDirect, signal));
  } catch {
    tryDirectSignal(signalDirect, signal);
  }
}

function signalWindowsTreeWithBun(
  bun: BunCommandRuntime,
  pid: number | undefined,
  force: boolean,
  signalDirect: (signal: TerminationSignal) => void,
): void {
  const signal = force ? "SIGKILL" : "SIGTERM";
  if (!Number.isSafeInteger(pid) || (pid ?? 0) <= 0) {
    tryDirectSignal(signalDirect, signal);
    return;
  }

  try {
    const taskkill = bun.spawn({
      cmd: ["taskkill", ...buildWindowsTaskkillArgs(pid as number, force)],
      stdout: "ignore",
      stderr: "ignore",
    });
    taskkill.unref?.();
    void taskkill.exited.then((code) => {
      if (code !== 0) tryDirectSignal(signalDirect, signal);
    }).catch(() => tryDirectSignal(signalDirect, signal));
  } catch {
    tryDirectSignal(signalDirect, signal);
  }
}

function signalWindowsTreeWithNode(
  spawn: typeof import("node:child_process").spawn,
  pid: number | undefined,
  force: boolean,
  signalDirect: (signal: TerminationSignal) => void,
): void {
  const signal = force ? "SIGKILL" : "SIGTERM";
  if (!Number.isSafeInteger(pid) || (pid ?? 0) <= 0) {
    tryDirectSignal(signalDirect, signal);
    return;
  }

  try {
    const taskkill = spawn("taskkill", buildWindowsTaskkillArgs(pid as number, force), {
      stdio: "ignore",
      windowsHide: true,
    });
    taskkill.once("error", () => tryDirectSignal(signalDirect, signal));
    taskkill.once("close", (code) => {
      if (code !== 0) tryDirectSignal(signalDirect, signal);
    });
  } catch {
    tryDirectSignal(signalDirect, signal);
  }
}

function signalProcessTree(
  pid: number | undefined,
  signal: TerminationSignal,
  detachedProcessGroup: boolean,
  signalGroup: (processGroupId: number, signal: TerminationSignal) => void,
  signalDirect: (signal: TerminationSignal) => void,
): void {
  if (detachedProcessGroup && Number.isSafeInteger(pid) && (pid ?? 0) > 0) {
    try {
      signalGroup(-(pid as number), signal);
      return;
    } catch (_) {
      // The child may have exited before its process group became observable.
      // Fall through to the direct handle so cancellation remains best effort.
    }
  }
  signalDirect(signal);
}

/**
 * Whether the process `pid` has verifiably exited, judged without the event
 * loop: its exit may be queued behind the caller.
 *
 * Only positive evidence counts. A process that is gone, or that the kernel
 * reports as a zombie awaiting its parent's wait, has exited. Anything else,
 * including a probe that could not run, is taken to be still running.
 */
export function processHasVerifiablyExited(
  pid: number | undefined,
  runProbe: SyncProbeRunner,
  getHost: () => ProcessStateHost | null = getNodeCompatibilityProcess,
  isWindows: () => boolean = isWindowsPlatform,
): boolean {
  if (isWindows()) return false;
  if (!Number.isSafeInteger(pid) || (pid ?? 0) <= 0) return false;
  const process = getHost();
  if (!process) return false;
  try {
    process.kill(pid as number, 0);
  } catch (error) {
    return (error as { code?: unknown } | null)?.code === "ESRCH";
  }

  // Signal 0 also reaches a zombie, so ask the kernel for the process state.
  try {
    if (process.platform === "linux") {
      // "<pid> (<comm>) <state> ...": comm may itself contain parentheses.
      const stat = runProbe("cat", [`/proc/${pid}/stat`]) ?? "";
      const stateAt = stat.lastIndexOf(")");
      return stateAt !== -1 && stat.slice(stateAt + 1).trimStart().startsWith("Z");
    }
    return (runProbe("ps", ["-o", "stat=", "-p", String(pid)]) ?? "").trimStart().startsWith("Z");
  } catch {
    return false;
  }
}

function createProcessGuard(
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  terminate: () => void,
  forceTerminate: () => void,
  releaseAfterForce: () => void,
  hasExited: () => boolean,
): {
  stop: (reason: TerminationReason) => void;
  reason: () => TerminationReason | null;
  clear: () => void;
} {
  let terminationReason: TerminationReason | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let forceKillId: ReturnType<typeof setTimeout> | undefined;
  let forceTerminationCompleted = false;
  const abortListener = () => stop("abort");

  if (timeoutMs && timeoutMs > 0) armDeadline(timeoutMs);
  if (signal) {
    addAbortSignalListenerOnce(signal, abortListener);
    if (isAbortSignalAborted(signal)) stop("abort");
  }

  return {
    stop,
    reason: () => terminationReason,
    clear: () => {
      if (timeoutId) clearTimeout(timeoutId);
      if (signal) removeAbortSignalListener(signal, abortListener);
      if (terminationReason === null) {
        if (forceKillId) clearTimeout(forceKillId);
        return;
      }

      // The directly managed process may settle after SIGTERM while a child in
      // its process group remains alive. Do not cancel escalation on that
      // abnormal settlement; force it immediately before releasing lifecycle
      // ownership.
      forceTerminateOnce();
    },
  };

  /**
   * A deadline is judged by the event loop, and so is the command's exit. When
   * the loop was blocked past the deadline, an exit that happened during the
   * block is still queued behind this callback, and declaring a timeout here
   * would blame a finished command for time the loop could not observe.
   *
   * A late callback therefore asks whether the command has already exited.
   * Only then does it defer the verdict, so the queued exit can settle the
   * command and clear the timer. A command that is still running is stopped at
   * once: the deferral is not a grace period in which it may finish.
   *
   * The verdict is deferred once. The deferred callback is scheduled after the
   * block ended, so an exit queued during it has been delivered by then. A
   * loop that keeps stalling must not postpone the deadline without bound.
   */
  function armDeadline(delayMs: number, mayDefer = true): void {
    const dueAt = performance.now() + delayMs;
    timeoutId = setTimeout(() => {
      if (
        mayDefer && performance.now() - dueAt > DEADLINE_STALL_TOLERANCE_MS &&
        commandHasExited()
      ) {
        armDeadline(DEADLINE_STALL_TOLERANCE_MS, false);
        return;
      }
      stop("timeout");
    }, delayMs);
  }

  function commandHasExited(): boolean {
    try {
      return hasExited();
    } catch {
      return false;
    }
  }

  function stop(reason: TerminationReason): void {
    if (terminationReason !== null) return;
    terminationReason = reason;
    try {
      terminate();
    } catch (_) {
      /* expected: best-effort terminate may fail if process already exited */
    }

    forceKillId = setTimeout(forceTerminateOnce, FORCE_KILL_GRACE_MS);
  }

  function forceTerminateOnce(): void {
    if (forceTerminationCompleted) return;
    forceTerminationCompleted = true;
    if (forceKillId) {
      clearTimeout(forceKillId);
      forceKillId = undefined;
    }
    try {
      forceTerminate();
    } catch (_) {
      /* expected: best-effort force terminate may fail if process already exited */
    } finally {
      releaseAfterForce();
    }
  }
}

interface CaptureBudget {
  remaining: number;
  /** Chunks delivered so far, counted whether or not they were retained. */
  chunksReceived: number;
  exceeded: boolean;
  onExceeded: () => void;
}

function createCaptureBudget(
  maxOutputBytes: number,
  onExceeded: () => void,
): CaptureBudget {
  return {
    remaining: maxOutputBytes,
    chunksReceived: 0,
    exceeded: false,
    onExceeded,
  };
}

function captureChunk(
  chunks: Uint8Array[],
  chunk: Uint8Array,
  budget: CaptureBudget,
): void {
  budget.chunksReceived += 1;
  const available = budget.remaining;
  if (available > 0) {
    // Invoke the typed-array intrinsic directly: Buffer#slice() returns a view
    // and can retain a much larger pooled backing allocation.
    const retained = apply(uint8ArraySlice, chunk, [
      0,
      Math.min(chunk.byteLength, available),
    ]);
    chunks.push(retained);
    budget.remaining -= retained.byteLength;
  }

  if (chunk.byteLength > available && !budget.exceeded) {
    budget.exceeded = true;
    budget.onExceeded();
  }
}

/** Whether any process is left in the POSIX process group led by `pid`. */
function processGroupHasMembers(pid: number): boolean {
  const process = getNodeCompatibilityProcess();
  // Without a probe, assume the group is live: the capture then waits for
  // end-of-file exactly as it did before the group could be inspected.
  if (!process) return true;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown } | null)?.code !== "ESRCH";
  }
}

/**
 * Stops an exited command's capture from waiting on a process the command
 * does not own.
 *
 * End-of-file on a capture pipe means every holder of its write end closed
 * it, not that the command finished. A write end can reach a process outside
 * the command: Deno creates stdio pipes and marks them close-on-exec in two
 * steps on macOS, so a child spawned by another thread between the two
 * inherits them and withholds end-of-file for its own lifetime. The command's
 * deadline then expires on a process that exited successfully long before.
 *
 * Once the command has exited and its process group is empty, nothing the
 * command owns can write again, so what remains to read is what the kernel
 * already buffered. Two consecutive checks that saw the group empty and no
 * chunk arrive make the capture a candidate for release. A descendant still
 * in the group keeps the capture open, as before.
 *
 * The checks alone do not show that the buffered output was read. They run on
 * a timer, and the runtime runs due timers before it delivers completed reads.
 * When the thread is held up between the checks (a synchronous spawn under
 * load is enough), both run before a single read is delivered, and releasing
 * then would drop output the kernel already holds. So a candidate is released
 * only once `afterEventLoopIterations` has seen the loop poll for I/O and
 * deliver its reads with still no chunk and the group still empty. Otherwise
 * the checks start over.
 *
 * `onGroupEmpty` is called on every check that finds the command exited with
 * its group empty: from then on the command itself has finished, whatever its
 * pipes still do.
 */
function createExitedCaptureRelease(
  pid: number,
  budget: CaptureBudget,
  onGroupEmpty: () => void,
  release: () => void,
): { start: () => void; clear: () => void } {
  let intervalId: ReturnType<typeof setInterval> | undefined;
  let cancelDrainConfirmation: (() => void) | undefined;
  let cleared = false;
  let seenChunks = 0;
  let idleChecks = 0;

  function clear(): void {
    cleared = true;
    cancelDrainConfirmation?.();
    cancelDrainConfirmation = undefined;
    if (intervalId === undefined) return;
    clearInterval(intervalId);
    intervalId = undefined;
  }

  function restartChecks(): void {
    seenChunks = budget.chunksReceived;
    idleChecks = 0;
  }

  function confirmDrainedThenRelease(): void {
    const chunksAtCandidate = budget.chunksReceived;
    cancelDrainConfirmation = afterEventLoopIterations(
      EXITED_CAPTURE_DRAIN_ITERATIONS,
      () => {
        cancelDrainConfirmation = undefined;
        if (cleared) return;
        if (budget.chunksReceived !== chunksAtCandidate || processGroupHasMembers(pid)) {
          restartChecks();
          return;
        }
        clear();
        release();
      },
    );
  }

  return {
    start: () => {
      if (cleared || intervalId !== undefined) return;
      seenChunks = budget.chunksReceived;
      if (!processGroupHasMembers(pid)) onGroupEmpty();
      intervalId = captureRequestContext()(() =>
        setInterval(() => {
          if (processGroupHasMembers(pid)) {
            restartChecks();
            return;
          }
          onGroupEmpty();
          // A chain of immediates can keep Deno running even the confirmation
          // timers without polling the pipes. Such a turn is not idle. Check
          // before scheduling our own immediate so we don't count it as work.
          if (
            budget.chunksReceived !== seenChunks ||
            getNodeCompatibilityProcess()?.getActiveResourcesInfo?.().includes("Immediate")
          ) {
            restartChecks();
            return;
          }
          idleChecks += 1;
          if (idleChecks < 2 || cancelDrainConfirmation !== undefined) return;
          confirmDrainedThenRelease();
        }, EXITED_CAPTURE_CHECK_MS)
      );
    },
    clear,
  };
}

type ImmediateScheduler = {
  setImmediate?: (callback: () => void) => unknown;
  clearImmediate?: (handle: unknown) => void;
};

/**
 * Calls `callback` once the event loop has completed `iterations` further
 * iterations, each of which polled the operating system for I/O and delivered
 * the reads that were ready. Returns a function that cancels the call.
 *
 * Neither a timer nor an immediate shows that on its own:
 *
 * - Timers that fall due while the thread is held up can all run in one
 *   iteration, ahead of its reads. A repeating timer can run twice in it.
 * - Immediates run after an iteration delivered its reads, but an iteration
 *   that only has immediates to run does not poll for I/O first.
 *
 * So each counted iteration is a timer armed from an immediate, followed by an
 * immediate armed from that timer. Armed outside the timer phase, the timer
 * cannot run in the iteration under way. The caller first excludes turns
 * kept runnable by other immediates, which can run timers without an I/O poll.
 * The final immediate runs after that iteration delivers its reads.
 *
 * Every Deno version this path supports provides immediates. Without them the
 * callback runs after as many timer turns, which is the evidence the capture
 * release relied on before.
 */
function afterEventLoopIterations(iterations: number, callback: () => void): () => void {
  const { setImmediate: scheduleImmediate, clearImmediate: cancelImmediate } =
    globalThis as ImmediateScheduler;
  let remaining = iterations;
  let timerId: ReturnType<typeof setTimeout> | undefined;

  if (typeof scheduleImmediate !== "function" || typeof cancelImmediate !== "function") {
    timerId = setTimeout(function turn(): void {
      if (remaining === 0) return callback();
      remaining -= 1;
      timerId = setTimeout(turn, 0);
    }, 0);
    return () => clearTimeout(timerId);
  }

  let cancelled = false;
  let immediate = scheduleImmediate(function afterReads(): void {
    if (cancelled) return;
    if (remaining === 0) return callback();
    remaining -= 1;
    timerId = setTimeout(() => {
      immediate = scheduleImmediate(afterReads);
    }, 0);
  });
  return () => {
    cancelled = true;
    clearTimeout(timerId);
    cancelImmediate(immediate);
  };
}

function decodeChunks(chunks: readonly Uint8Array[]): string {
  const total = chunks.reduce((acc, chunk) => acc + chunk.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(merged);
}

interface StreamCapture {
  readonly result: Promise<string>;
  cancel(reason?: unknown): void;
}

function captureStreamToString(
  stream: ReadableStream<Uint8Array>,
  budget: CaptureBudget,
): StreamCapture {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let cancelled = false;

  return {
    result: (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) captureChunk(chunks, value, budget);
        }
      } catch (error) {
        if (!cancelled) throw error;
      } finally {
        reader.releaseLock();
      }
      return decodeChunks(chunks);
    })(),
    cancel: (reason?: unknown) => {
      if (cancelled) return;
      cancelled = true;
      try {
        const cancellation = reader.cancel(reason);
        void cancellation.catch(() => {});
      } catch {
        // The stream may already have closed between termination and release.
      }
    },
  };
}

function resolveShellCommand(
  cmd: string,
  args: readonly string[],
): { cmd: string; args: string[] } {
  if (isWindowsPlatform()) {
    return { cmd: "cmd.exe", args: ["/d", "/s", "/c", cmd, ...args] };
  }
  if (args.length === 0) {
    return { cmd: "sh", args: ["-c", cmd] };
  }
  return {
    cmd: "sh",
    args: ["-c", 'exec "$@"', "sh", cmd, ...args],
  };
}

/**
 * Run a command and return the result.
 * Works across Deno, Node.js, and Bun.
 *
 * @param cmd - Command to run
 * @param options - Command options
 * @param options.capture - Capture stdout/stderr to return in result
 * @param options.inherit - Inherit stdio from parent (shows output in terminal)
 * @param options.shell - Use shell to run command (needed for .cmd on Windows)
 */
export async function runCommand(
  cmd: string,
  options: CommandOptions = {},
): Promise<CommandResult> {
  const {
    args = [],
    cwd: cmdCwd,
    env: cmdEnv,
    clearEnv = false,
    capture = false,
    inherit = false,
    shell = false,
    timeoutMs,
    signal,
    terminateProcessTreeOnExit = false,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  } = options;
  validateAbortSignal(signal);
  if (typeof terminateProcessTreeOnExit !== "boolean") {
    throw new TypeError("terminateProcessTreeOnExit must be a boolean");
  }
  const effectiveTimeoutMs = resolveCommandTimeoutMs(timeoutMs);
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new RangeError("maxOutputBytes must be a positive safe integer");
  }
  if (signal && isAbortSignalAborted(signal)) {
    return createTerminationResult("abort", 0);
  }

  // Determine stdio mode: inherit > capture > null
  const shouldCapture = capture && !inherit;
  const stdioMode = inherit ? "inherit" : shouldCapture ? "piped" : "null";
  const detachedProcessGroup = !isWindowsPlatform() &&
    (
      effectiveTimeoutMs !== undefined ||
      signal !== undefined ||
      shouldCapture ||
      terminateProcessTreeOnExit
    );

  const deno = IS_DENO ? getDenoRuntime() : undefined;
  if (deno) {
    const denoCommand = shell ? resolveShellCommand(cmd, args) : { cmd, args };
    const command = new deno.Command(denoCommand.cmd, {
      args: [...denoCommand.args],
      cwd: cmdCwd,
      env: cmdEnv,
      clearEnv,
      stdin: inherit ? "inherit" : "null",
      stdout: stdioMode,
      stderr: stdioMode,
      detached: detachedProcessGroup,
    });

    const child = command.spawn();
    const windowsPlatform = isWindowsPlatform();
    const directSignal = (terminationSignal: TerminationSignal) => child.kill(terminationSignal);
    const signalChild = (terminationSignal: TerminationSignal) =>
      windowsPlatform
        ? signalWindowsTreeWithDeno(
          deno,
          child.pid,
          terminationSignal === "SIGKILL",
          directSignal,
        )
        : signalProcessTree(
          child.pid,
          terminationSignal,
          detachedProcessGroup,
          (processGroupId, groupSignal) => deno.kill(processGroupId, groupSignal),
          directSignal,
        );
    const captures: { stdout?: StreamCapture; stderr?: StreamCapture } = {};
    let exitObserved = false;
    // The command exited and emptied its process group before its deadline.
    // What follows is only the drain of pipes that something else holds open,
    // and the deadline bounds that drain without turning the exit into a
    // timeout.
    let finishedBeforeDeadline = false;
    const guard = createProcessGuard(
      effectiveTimeoutMs,
      signal,
      () => signalChild("SIGTERM"),
      () => signalChild("SIGKILL"),
      () => {
        const reason = new Error("Command capture closed after forced termination");
        captures.stdout?.cancel(reason);
        captures.stderr?.cancel(reason);
      },
      () =>
        exitObserved ||
        processHasVerifiablyExited(child.pid, createDenoProbeRunner(deno)),
    );
    const captureBudget = createCaptureBudget(
      maxOutputBytes,
      () => guard.stop("output-limit"),
    );
    captures.stdout = shouldCapture && child.stdout
      ? captureStreamToString(child.stdout, captureBudget)
      : undefined;
    captures.stderr = shouldCapture && child.stderr
      ? captureStreamToString(child.stderr, captureBudget)
      : undefined;
    const exitedCaptureRelease = shouldCapture && detachedProcessGroup
      ? createExitedCaptureRelease(child.pid, captureBudget, () => {
        if (guard.reason() === null) finishedBeforeDeadline = true;
      }, () => {
        const reason = new Error("Command capture closed after the command exited");
        captures.stdout?.cancel(reason);
        captures.stderr?.cancel(reason);
      })
      : undefined;
    const exitStatus = child.status.then((status) => {
      exitObserved = true;
      exitedCaptureRelease?.start();
      return status;
    });

    try {
      const [status, stdout, stderr] = await Promise.all([
        exitStatus,
        captures.stdout?.result ?? Promise.resolve(undefined),
        captures.stderr?.result ?? Promise.resolve(undefined),
      ]);

      const reason = guard.reason();
      if (reason && !(reason === "timeout" && finishedBeforeDeadline)) {
        return createTerminationResult(
          reason,
          reason === "timeout" ? effectiveTimeoutMs ?? 0 : maxOutputBytes,
          stdout,
          stderr,
          captureBudget.exceeded,
        );
      }

      return {
        success: status.success,
        code: status.code,
        stdout,
        stderr,
      };
    } finally {
      exitedCaptureRelease?.clear();
      if (terminateProcessTreeOnExit && guard.reason() === null) {
        tryForceSettledProcessTree(signalChild);
      }
      guard.clear();
    }
  }

  if (IS_BUN) {
    const bunGlobal = globalThis as typeof globalThis & {
      Bun: BunCommandRuntime;
    };

    const bunStdio = inherit ? "inherit" : shouldCapture ? "pipe" : "ignore";

    const shellCommand = shell ? resolveShellCommand(cmd, args) : null;
    const bunCmd = shellCommand ? [shellCommand.cmd, ...shellCommand.args] : [cmd, ...args];

    const proc = bunGlobal.Bun.spawn({
      cmd: bunCmd,
      cwd: cmdCwd,
      detached: detachedProcessGroup,
      env: clearEnv ? cmdEnv ?? {} : cmdEnv ? { ...getProcessEnvironment(), ...cmdEnv } : undefined,
      stdout: bunStdio,
      stderr: bunStdio,
    });

    const windowsPlatform = isWindowsPlatform();
    const directSignal = (terminationSignal: TerminationSignal) => proc.kill?.(terminationSignal);
    const signalChild = (terminationSignal: TerminationSignal) =>
      windowsPlatform
        ? signalWindowsTreeWithBun(
          bunGlobal.Bun,
          proc.pid,
          terminationSignal === "SIGKILL",
          directSignal,
        )
        : signalProcessTree(
          proc.pid,
          terminationSignal,
          detachedProcessGroup,
          (processGroupId, groupSignal) => {
            if (!runtimeProcess) throw new Error("Runtime process unavailable");
            runtimeProcess.kill(processGroupId, groupSignal);
          },
          directSignal,
        );
    const captures: { stdout?: StreamCapture; stderr?: StreamCapture } = {};
    let exitObserved = false;
    void proc.exited.then(() => {
      exitObserved = true;
    }, () => {});
    const guard = createProcessGuard(
      effectiveTimeoutMs,
      signal,
      () => signalChild("SIGTERM"),
      () => signalChild("SIGKILL"),
      () => {
        const reason = new Error("Command capture closed after forced termination");
        captures.stdout?.cancel(reason);
        captures.stderr?.cancel(reason);
      },
      () =>
        exitObserved ||
        processHasVerifiablyExited(proc.pid, createBunProbeRunner(bunGlobal.Bun)),
    );
    const captureBudget = createCaptureBudget(
      maxOutputBytes,
      () => guard.stop("output-limit"),
    );
    captures.stdout = shouldCapture && proc.stdout
      ? captureStreamToString(proc.stdout, captureBudget)
      : undefined;
    captures.stderr = shouldCapture && proc.stderr
      ? captureStreamToString(proc.stderr, captureBudget)
      : undefined;

    try {
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        captures.stdout?.result ?? Promise.resolve(undefined),
        captures.stderr?.result ?? Promise.resolve(undefined),
      ]);

      const reason = guard.reason();
      if (reason) {
        return createTerminationResult(
          reason,
          reason === "timeout" ? effectiveTimeoutMs ?? 0 : maxOutputBytes,
          stdout,
          stderr,
          captureBudget.exceeded,
        );
      }

      return { success: code === 0, code, stdout, stderr };
    } finally {
      if (terminateProcessTreeOnExit && guard.reason() === null) {
        tryForceSettledProcessTree(signalChild);
      }
      guard.clear();
    }
  }

  if (!runtimeProcess) return { success: false, code: 1 };
  const process = runtimeProcess;

  const { spawn, spawnSync } = await dynamicImport<typeof import("node:child_process")>(
    "node:child_process",
  );
  if (signal && isAbortSignalAborted(signal)) {
    return createTerminationResult("abort", 0);
  }

  const nodeStdio: [
    "ignore" | "inherit" | "pipe",
    "ignore" | "inherit" | "pipe",
    "ignore" | "inherit" | "pipe",
  ] = inherit
    ? ["inherit", "inherit", "inherit"]
    : capture
    ? ["ignore", "pipe", "pipe"]
    : ["ignore", "ignore", "ignore"];

  return await new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: cmdCwd,
      env: clearEnv ? cmdEnv ?? {} : cmdEnv ? { ...process.env, ...cmdEnv } : undefined,
      stdio: nodeStdio,
      shell,
      detached: detachedProcessGroup,
    });

    const stdoutChunks: Uint8Array[] = [];
    const stderrChunks: Uint8Array[] = [];
    const windowsPlatform = isWindowsPlatform();
    const directSignal = (terminationSignal: TerminationSignal) => child.kill(terminationSignal);
    const signalChild = (terminationSignal: TerminationSignal) =>
      windowsPlatform
        ? signalWindowsTreeWithNode(
          spawn,
          child.pid,
          terminationSignal === "SIGKILL",
          directSignal,
        )
        : signalProcessTree(
          child.pid,
          terminationSignal,
          detachedProcessGroup,
          (processGroupId, groupSignal) => process.kill(processGroupId, groupSignal),
          directSignal,
        );
    const guard = createProcessGuard(
      effectiveTimeoutMs,
      signal,
      () => signalChild("SIGTERM"),
      () => signalChild("SIGKILL"),
      () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      },
      () =>
        child.exitCode !== null || child.signalCode !== null ||
        processHasVerifiablyExited(child.pid, createNodeProbeRunner(spawnSync)),
    );
    const captureBudget = createCaptureBudget(
      maxOutputBytes,
      () => guard.stop("output-limit"),
    );
    let resultSettled = false;

    const settleProcessOwnership = (): boolean => {
      if (resultSettled) return false;
      resultSettled = true;
      if (terminateProcessTreeOnExit && guard.reason() === null) {
        tryForceSettledProcessTree(signalChild);
      }
      guard.clear();
      return true;
    };

    if (shouldCapture) {
      child.stdout?.on("data", (data: Uint8Array) => {
        captureChunk(stdoutChunks, data, captureBudget);
      });
      child.stderr?.on("data", (data: Uint8Array) => {
        captureChunk(stderrChunks, data, captureBudget);
      });
    }

    child.on("close", (code) => {
      if (!settleProcessOwnership()) return;
      const stdout = shouldCapture ? decodeChunks(stdoutChunks) : undefined;
      const stderr = shouldCapture ? decodeChunks(stderrChunks) : undefined;

      const reason = guard.reason();
      if (reason) {
        resolve(
          createTerminationResult(
            reason,
            reason === "timeout" ? effectiveTimeoutMs ?? 0 : maxOutputBytes,
            stdout,
            stderr,
            captureBudget.exceeded,
          ),
        );
        return;
      }

      resolve({
        success: code === 0,
        code: code ?? 1,
        stdout,
        stderr,
      });
    });

    child.on("error", (spawnError: Error) => {
      if (!settleProcessOwnership()) return;
      const stdout = shouldCapture ? decodeChunks(stdoutChunks) : undefined;
      const stderr = shouldCapture ? decodeChunks(stderrChunks) : undefined;
      // Include the spawn error message so callers can distinguish ENOENT
      // ("command not found"), EACCES ("permission denied"), etc.
      resolve({
        success: false,
        code: 1,
        stdout,
        stderr: shouldCapture
          ? (stderr
            ? `${stderr}\nSpawn error: ${spawnError.message}`
            : `Spawn error: ${spawnError.message}`)
          : undefined,
      });
    });
  });
}
