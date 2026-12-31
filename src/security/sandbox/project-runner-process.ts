/**
 * Project runner process
 *
 * The host's handle on one runner process. It offers the part of the `Worker`
 * interface that `ProjectWorker` uses, so a project can run in a process of its
 * own without a second copy of the request, timeout and stream handling.
 *
 * The host listens on a Unix socket in a private directory, starts the runner
 * with the socket path, and accepts exactly one connection. The runner must
 * present a one-time token it received on stdin before any message is passed.
 *
 * @module security/sandbox/project-runner-process
 */

import { serverLogger } from "#veryfront/utils";
import { captureRequestContext } from "#veryfront/utils/logger/request-context.ts";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import {
  getHostEnv,
  getTrustedProjectEnvSnapshot,
} from "#veryfront/platform/compat/process/env.ts";
import { getFrameworkRootFromMeta } from "#veryfront/platform/compat/vfs-paths.ts";
import { isCompiledBinaryRuntime } from "./worker-permissions.ts";
import { encodeRunnerFrame, readRunnerFrames } from "./runner-frame-codec.ts";

const logger = serverLogger.component("project-runner-process");

/** How long a runner may take to connect and present its token. */
export const PROJECT_RUNNER_START_TIMEOUT_MS = 10_000;

/** How long a connected runner may go without reporting its memory. */
export const PROJECT_RUNNER_MEMORY_REPORT_TIMEOUT_MS = 10_000;

/** Deno permissions of the worker inside the runner. */
export interface ProjectRunnerPermissions {
  read: readonly string[] | boolean;
  write: readonly string[] | boolean;
  net: readonly string[] | boolean;
  env: readonly string[] | boolean;
  run: boolean;
  ffi: boolean;
  sys: boolean;
  import: readonly string[] | boolean;
}

export interface ProjectRunnerProcessOptions {
  /**
   * Permissions of the worker inside the runner. A runner started ahead of
   * time has none until {@link ProjectRunnerProcess.adopt} gives it some.
   */
  permissions?: Readonly<ProjectRunnerPermissions>;
  /** Override for tests: the command that starts a runner, without the socket path. */
  command?: readonly string[];
  startTimeoutMs?: number;
  /** How long a connected runner may go without reporting its memory. */
  memoryReportTimeoutMs?: number;
  /**
   * Override for tests: reads a process's resident memory in bytes. Throws,
   * or returns undefined, when it cannot.
   */
  readProcessMemory?: (pid: number) => number | undefined;
}

/**
 * First argument that starts a compiled binary as a project runner instead of
 * the command line. The binary's entry point checks for the same value.
 */
export const PROJECT_RUNNER_ARGUMENT = "__veryfront_internal_project_runner";

/**
 * Environment variable that names an executable to start the runner with. When
 * it is set, the host runs that executable with the runner's command as its
 * arguments, and does not start a runner any other way.
 */
export const PROJECT_RUNNER_LAUNCHER_ENV = "WORKER_ISOLATION_PROCESS_LAUNCHER";

/** The configured launcher, or null when none is configured. */
function configuredRunnerLauncher(): string | null {
  const launcher = getHostEnv(PROJECT_RUNNER_LAUNCHER_ENV);
  if (launcher === undefined || launcher === "") return null;
  if (!launcher.startsWith("/")) {
    throw new RunnerStartError("the configured launcher is not an absolute path");
  }
  return launcher;
}

/**
 * Whether this runtime can start a runner process: from source with the Deno
 * executable, or from a compiled host by starting its own binary again.
 */
export function isProjectRunnerProcessSupported(): boolean {
  return typeof Deno !== "undefined" && typeof Deno.Command === "function";
}

function permissionList(flag: string, scope: readonly string[] | boolean): string[] {
  if (scope === false) return [];
  if (scope === true) return [`--allow-${flag}`];
  for (const entry of scope) {
    if (entry.includes(",")) {
      throw INVALID_ARGUMENT.create({
        detail: `Project runner ${flag} scope entries cannot contain a comma`,
      });
    }
  }
  return scope.length === 0 ? [] : [`--allow-${flag}=${scope.join(",")}`];
}

function widenScope(
  scope: readonly string[] | boolean,
  extra: readonly string[],
): readonly string[] | true {
  if (scope === true) return true;
  return scope === false ? extra : [...scope, ...extra];
}

/** The runner's own Deno flags: the worker's scope plus the control socket. */
function sourceRunnerCommand(
  permissions: Readonly<ProjectRunnerPermissions>,
  socketPath: string,
): string[] {
  // Run from source, the runner loads the worker script and what it imports
  // from the framework checkout. The worker inside it is not given that scope.
  const read = widenScope(permissions.read, [
    getFrameworkRootFromMeta(import.meta.url),
    socketPath,
  ]);
  return [
    Deno.execPath(),
    "run",
    "--no-prompt",
    "--cached-only",
    "--unstable-worker-options",
    ...permissionList("read", read),
    ...permissionList("write", widenScope(permissions.write, [socketPath])),
    ...permissionList("net", widenScope(permissions.net, [`unix:${socketPath}`])),
    import.meta.resolve("./project-runner-main.ts"),
  ];
}

/**
 * A compiled host starts its own binary as the runner. The runner then reads
 * the same embedded framework files the host prepared the project's modules
 * against, which a separate binary could not.
 */
function compiledRunnerCommand(): string[] {
  return [Deno.execPath(), PROJECT_RUNNER_ARGUMENT];
}

function defaultRunnerCommand(
  permissions: Readonly<ProjectRunnerPermissions> | null,
  socketPath: string,
): string[] {
  if (isCompiledBinaryRuntime()) return compiledRunnerCommand();
  // Run from source, the permissions are part of the command.
  if (permissions === null) throw new RunnerStartError("has no permissions to start with");
  return sourceRunnerCommand(permissions, socketPath);
}

/**
 * Whether a runner can be started before the project it will serve is known.
 * A compiled runner's command is the same for every project; run from source
 * it is not, so only a given command can be started ahead.
 */
export function canPrestartProjectRunner(command?: readonly string[]): boolean {
  return isProjectRunnerProcessSupported() && (command !== undefined || isCompiledBinaryRuntime());
}

function runnerEnvironment(): Record<string, string> {
  // The runner starts from an empty environment. These settings only tell Deno
  // where its module cache is and keep its output plain.
  const env: Record<string, string> = {
    NO_COLOR: "1",
    DENO_NO_UPDATE_CHECK: "1",
    // The launcher's sandbox gives the runner no writable directory. Deno
    // aborts the whole process when the Cache API cannot open its database on
    // disk, so project code that calls `caches.open` keeps it in memory.
    DENO_CACHE_DB_MODE: "memory",
  };
  for (const key of ["DENO_DIR", "HOME"]) {
    const value = getHostEnv(key);
    if (value) env[key] = value;
  }
  return env;
}

// The scoped Deno.Command adds the current project snapshot even with clearEnv.
// Only the worker protocol may supply project values, after server-only keys are
// removed. Use an empty scope for both the runner and its dependency cache.
async function createRunnerCommand(
  executable: string,
  options: Omit<Deno.CommandOptions, "env" | "clearEnv">,
): Promise<Deno.Command> {
  const create = () =>
    new Deno.Command(executable, { ...options, clearEnv: true, env: runnerEnvironment() });
  if (getTrustedProjectEnvSnapshot() === undefined) return create();
  // Loading storage installs the project environment views. Only import it
  // where the server has already registered a project scope.
  const { runWithProjectEnv } = await import("#veryfront/server/project-env/storage.ts");
  return runWithProjectEnv({}, create);
}

// Deno's import permission does not prevent npm downloads. Resolve dependencies
// without executing them before the source runner starts in cache-only mode.
async function cacheSourceModules(modules: string[], flags: string[] = []): Promise<void> {
  const signal = AbortSignal.timeout(30_000);
  const command = await createRunnerCommand(Deno.execPath(), {
    args: ["cache", "--no-check", ...flags, ...modules],
    signal,
    stdout: "null",
    stderr: "piped",
  });
  const result = await command.output();
  if (!result.success) {
    // Registry URLs, file paths and package names in stderr can be private.
    const diagnostic = new TextDecoder().decode(result.stderr);
    let reason = "dependency resolution failed";
    if (signal.aborted) reason = "timed out";
    else if (/lockfile|deno\.json|nodeModules/i.test(diagnostic)) reason = "configuration error";
    else if (/does not exist|not found|no matching version|could not find/i.test(diagnostic)) {
      reason = "package or version unavailable";
    } else if (/request|connect|fetch/i.test(diagnostic)) reason = "registry request failed";
    throw new RunnerStartError(`could not cache source dependencies (${reason})`);
  }
}

/** Only the packages selected by the host's declared dependency rewrite. */
export async function cacheSourceRunnerPackages(packages: string[]): Promise<void> {
  if (packages.some((specifier) => !specifier.startsWith("npm:"))) {
    throw new RunnerStartError("expected an npm dependency");
  }
  // npm: entrypoints have no framework file from which to discover config.
  // Populate Deno's global cache without using the project's install or lock.
  await cacheSourceModules(packages, ["--no-config", "--node-modules-dir=none", "--no-lock"]);
}

// Concurrent runners share the framework graph. A failed preparation can be
// retried on the next launch.
let frameworkCache: Promise<void> | undefined;
function cacheRunnerFramework(): Promise<void> {
  frameworkCache ??= cacheSourceModules([
    import.meta.resolve("./project-runner-main.ts"),
    import.meta.resolve("./worker-script.ts"),
  ]).catch((error) => {
    frameworkCache = undefined;
    throw error;
  });
  return frameworkCache;
}

/**
 * Resident memory of a process as the kernel counts it, in bytes. Only Linux
 * offers it as a file; elsewhere the runner's own reports are all there is.
 * `status` gives it in kB, so the page size does not matter. A process that
 * has exited but was not collected yet has no such line.
 */
export function readProcessResidentMemory(pid: number): number | undefined {
  if (Deno.build.os !== "linux") return undefined;
  const line = /^VmRSS:\s+(\d+) kB$/m.exec(Deno.readTextFileSync(`/proc/${pid}/status`));
  return line === null ? undefined : Number(line[1]) * 1024;
}

/** Whether a failed direct read was logged: one warning says it for the host. */
let directReadFailureLogged = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function writeAll(connection: Deno.Conn, bytes: Uint8Array): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    written += await connection.write(bytes.subarray(written));
  }
}

/** A start-up failure whose message is safe to report as the failure reason. */
class RunnerStartError extends Error {}

export class ProjectRunnerProcess {
  /** Runs work in the context of the worker that adopted the runner, or that created it. */
  private runInContext = captureRequestContext();
  /** Called once when the runner fails or ends without being asked to. */
  onerror: ((event: Event) => void) | null = null;

  private failure: string | null = null;

  /** Why the runner failed, or null while it has not. Never holds project data. */
  get failureReason(): string | null {
    return this.failure;
  }

  private permissions: Readonly<ProjectRunnerPermissions> | null;
  /** The connected runner's messages, once it has been started. */
  private launched: Promise<AsyncGenerator<unknown>> | null = null;
  private readonly command?: readonly string[];
  private readonly startTimeoutMs: number;
  private controlPort: MessagePort | null = null;
  private child: Deno.ChildProcess | null = null;
  private connection: Deno.Conn | null = null;
  private listener: Deno.Listener | null = null;
  private socketDirectory: string | null = null;
  private writes: Promise<void> = Promise.resolve();
  private started = false;
  private ended = false;
  private memoryBytes: number | undefined = undefined;
  private baselineMemoryBytes: number | undefined = undefined;
  /** What {@link readDirectMemoryBytes} gave at the first report. */
  private baselineDirectMemoryBytes: number | undefined = undefined;
  private cpuMicros: number | undefined = undefined;
  private memoryReportDueAt: number | null = null;
  private readonly memoryReportTimeoutMs: number;
  private readonly readProcessMemory: (pid: number) => number | undefined;
  /** Whether the host has read this runner's memory itself. */
  private directMemoryReadWorked = false;
  private readonly exit = Promise.withResolvers<void>();
  private spawned = false;
  private cleanup: Promise<void> = Promise.resolve();

  /**
   * Settles once the runner process has exited and its socket directory is
   * gone, or at once if no process was started. Never rejects.
   */
  get closed(): Promise<void> {
    const exited = this.spawned ? this.exit.promise : Promise.resolve();
    return exited.then(() => this.cleanup);
  }

  constructor(options: ProjectRunnerProcessOptions) {
    this.permissions = options.permissions ?? null;
    this.command = options.command;
    this.startTimeoutMs = options.startTimeoutMs ?? PROJECT_RUNNER_START_TIMEOUT_MS;
    this.memoryReportTimeoutMs = options.memoryReportTimeoutMs ??
      PROJECT_RUNNER_MEMORY_REPORT_TIMEOUT_MS;
    this.readProcessMemory = options.readProcessMemory ?? readProcessResidentMemory;
  }

  /**
   * The private directory the runner's sockets live in, created on first use.
   * Under a sandbox that restricts the runner's file view, this directory is
   * the only place besides its allowed paths that the runner can reach, so
   * anything the runner must connect to (the egress broker) is served here.
   * It is removed with the runner.
   */
  reserveSocketDirectory(): string {
    if (this.ended) throw new RunnerStartError("was stopped before its socket directory existed");
    this.socketDirectory ??= Deno.makeTempDirSync({ prefix: "vf-runner-" });
    return this.socketDirectory;
  }

  /**
   * Accepts the worker bootstrap message. The control port in it is kept on
   * the host; everything posted to its other end is sent to the runner, and
   * every message from the runner is delivered there.
   */
  postMessage(message: unknown, _transfer?: readonly Transferable[]): void {
    if (this.started || this.ended) {
      throw INVALID_ARGUMENT.create({ detail: "A project runner accepts one bootstrap message" });
    }
    if (this.permissions === null) {
      throw INVALID_ARGUMENT.create({ detail: "A project runner needs permissions" });
    }
    if (!isRecord(message) || !(message.controlPort instanceof MessagePort)) {
      throw INVALID_ARGUMENT.create({ detail: "A project runner needs a control port" });
    }
    const { controlPort, ...bootstrap } = message;
    this.started = true;
    this.controlPort = controlPort as MessagePort;
    void this.run(bootstrap).catch((error) => this.failStart(error));
  }

  /**
   * Start the runner process now, before the project it will serve is known.
   * The runner connects, presents its token and then waits. It holds no
   * project's code or data until {@link adopt} and the bootstrap message.
   */
  prestart(): void {
    if (this.launched !== null || this.started || this.ended) {
      throw INVALID_ARGUMENT.create({ detail: "A project runner starts once" });
    }
    this.launched = this.launch();
    this.launched.catch((error) => this.failStart(error));
  }

  /**
   * Settles once a runner started ahead of time is connected and waiting:
   * true when it is, false when it failed or was stopped first.
   */
  get ready(): Promise<boolean> {
    if (this.launched === null) return Promise.resolve(false);
    return this.launched.then(() => !this.ended, () => false);
  }

  /** Give a runner started ahead of time the permissions of its project's worker. */
  adopt(permissions: Readonly<ProjectRunnerPermissions>): void {
    if (this.permissions !== null || this.started || this.ended) {
      throw INVALID_ARGUMENT.create({
        detail: "A project runner is adopted once, before it starts",
      });
    }
    this.permissions = permissions;
    this.runInContext = captureRequestContext();
  }

  private failStart(error: unknown): void {
    this.fail(
      `Project runner failed: ${
        error instanceof RunnerStartError ? error.message : "start-up or protocol error"
      }`,
      error,
    );
  }

  /**
   * Resident memory of the process the host started, as the host reads it now,
   * or undefined when it cannot. A launcher that replaces itself with the
   * runner makes that the runner; one that stays as its parent makes it the
   * launcher. This figure therefore only adds to the runner's reports: it can
   * raise what a runner is charged with, never lower it.
   */
  private readDirectMemoryBytes(): number | undefined {
    const pid = this.child?.pid;
    if (pid === undefined) return undefined;
    let bytes: number | undefined;
    let cause: unknown;
    try {
      bytes = this.readProcessMemory(pid);
    } catch (error) {
      cause = error;
    }
    if (bytes !== undefined && Number.isSafeInteger(bytes) && bytes > 0) {
      this.directMemoryReadWorked = true;
      return bytes;
    }
    // One read can fail because the runner is just ending. A runner whose
    // memory was never readable points at the host, so that is worth a warning.
    if (cause !== undefined && !this.directMemoryReadWorked && !directReadFailureLogged) {
      directReadFailureLogged = true;
      logger.warn("Runner memory cannot be read directly; using the runners' reports", {
        error: cause,
      });
    }
    return undefined;
  }

  /**
   * Resident memory of the runner process in bytes: the larger of what it last
   * reported and what the host reads now, where the system offers that. Returns
   * undefined while there is no connected runner or before its first report.
   * Throws when a connected runner has stopped reporting, whether or not the
   * host can read the figure itself.
   */
  readMemoryBytes(): number | undefined {
    const reported = this.readReportedMemoryBytes();
    if (reported === undefined) return undefined;
    return Math.max(reported, this.readDirectMemoryBytes() ?? 0);
  }

  private readReportedMemoryBytes(): number | undefined {
    if (this.ended || this.memoryReportDueAt === null) return undefined;
    if (Date.now() > this.memoryReportDueAt) {
      throw new Error("Project runner stopped reporting its memory");
    }
    return this.memoryBytes;
  }

  /**
   * Resident memory the runner process has taken on since it connected, in
   * bytes: the current figure minus the one it started from, for its reports
   * and the host's own reading apart, whichever is larger. The start is the
   * runner's first report, which it sends before it creates the worker. Returns undefined while there is no connected runner,
   * and throws when a connected runner has stopped reporting, as
   * {@link readMemoryBytes} does.
   *
   * A sandboxed runtime can account a process's resident memory differently
   * from the host kernel, and charge the runner for its own start-up cost:
   * serving one trivial route, the same runner image reports 123 MiB under
   * runc and 677 MiB under gVisor's runsc, and under runsc the first report
   * alone was already past a 512 MiB budget. Only the growth over the figure
   * the runner itself started from is comparable across runtimes, so that is
   * what a per-runner memory budget is applied to.
   *
   * The runner sends that first report as soon as it is told to start, which
   * is before the worker module is loaded, so loading the framework worker
   * counts as growth: about 64 MiB of a budget under runc. The alternative is
   * a baseline taken once the worker has loaded, which needs the worker to say
   * so; it is not worth a message of its own while the budget is 512 MiB.
   */
  readMemoryGrowthBytes(): number | undefined {
    const bytes = this.readReportedMemoryBytes();
    if (bytes === undefined) return undefined;
    // A figure that is smaller than the baseline is memory given back, not
    // growth; the budget is about what a runner has taken on beyond its start.
    const reported = bytes - (this.baselineMemoryBytes ?? bytes);
    const direct = this.baselineDirectMemoryBytes === undefined
      ? 0
      : (this.readDirectMemoryBytes() ?? 0) - this.baselineDirectMemoryBytes;
    return Math.max(0, reported, direct);
  }

  /**
   * CPU time the runner process has used since it started, in milliseconds,
   * as the runner last reported it. Returns undefined while there is no
   * connected runner. Throws when a connected runner has stopped reporting.
   */
  readCpuMs(): number | undefined {
    if (this.ended || this.memoryReportDueAt === null) return undefined;
    if (Date.now() > this.memoryReportDueAt) {
      throw new Error("Project runner stopped reporting its CPU time");
    }
    return this.cpuMicros === undefined ? undefined : this.cpuMicros / 1_000;
  }

  private recordUsageReport(report: unknown[]): void {
    const [bytes, cpuMicros] = report;
    if (
      report.length !== 2 ||
      typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 ||
      typeof cpuMicros !== "number" || !Number.isSafeInteger(cpuMicros) ||
      // CPU time only grows; a smaller value would hide what was used.
      cpuMicros < (this.cpuMicros ?? 0)
    ) {
      this.fail("Project runner sent an invalid usage report");
      return;
    }
    this.memoryBytes = bytes;
    // The first report is the runner's own start-up cost, which the runtime
    // decides; every later one is measured against it.
    if (this.baselineMemoryBytes === undefined) {
      this.baselineMemoryBytes = bytes;
      // A busy host can handle this report late, when the runner already holds
      // more. The report then is the better figure for the start.
      this.baselineDirectMemoryBytes = Math.min(bytes, this.readDirectMemoryBytes() ?? bytes);
    }
    this.cpuMicros = cpuMicros;
    this.memoryReportDueAt = Date.now() + this.memoryReportTimeoutMs;
  }

  /** Kill the runner and release everything the host holds for it. */
  terminate(): void {
    if (this.ended) return;
    this.ended = true;
    this.release();
  }

  private async run(bootstrap: Record<string, unknown>): Promise<void> {
    this.launched ??= this.launch();
    const frames = await this.launched;
    if (this.ended) return;
    if (this.permissions === null) throw new RunnerStartError("has no permissions to start with");

    this.send({ type: "start", permissions: this.permissions, bootstrap });
    const port = this.controlPort;
    if (!port || this.ended) return;
    port.onmessage = (event: MessageEvent) => this.send(event.data);

    this.memoryReportDueAt = Date.now() + this.memoryReportTimeoutMs;
    for await (const message of frames) {
      if (this.ended) return;
      // An array is the runner's own usage report, never a worker message.
      if (Array.isArray(message)) this.recordUsageReport(message);
      else if (typeof message === "object" && message !== null) port.postMessage(message);
      else this.fail("Project runner sent a message that is not a record");
    }
    if (!this.ended) this.fail("Project runner closed its connection");
  }

  /** Start the process and take its connection as far as the token. */
  private async launch(): Promise<AsyncGenerator<unknown>> {
    if (!isProjectRunnerProcessSupported()) {
      throw new RunnerStartError("this runtime cannot start processes");
    }
    const launcher = configuredRunnerLauncher();
    if (!this.command && !isCompiledBinaryRuntime()) await cacheRunnerFramework();
    if (this.ended) throw new RunnerStartError("was stopped while starting");
    const directory = this.reserveSocketDirectory();
    const socketPath = `${directory}/control.sock`;
    const listener = Deno.listen({ transport: "unix", path: socketPath });
    this.listener = listener;

    const runnerCommand = this.command ?? defaultRunnerCommand(this.permissions, socketPath);
    const command = launcher === null ? runnerCommand : [launcher, ...runnerCommand];
    const token = crypto.randomUUID() + crypto.randomUUID();
    const launchCommand = await createRunnerCommand(command[0]!, {
      args: [...command.slice(1), socketPath],
      stdin: "piped",
      stdout: "inherit",
      stderr: "inherit",
    });
    if (this.ended) throw new RunnerStartError("was stopped while starting");
    const child = launchCommand.spawn();
    this.child = child;
    this.spawned = true;
    // A runner must not keep the host alive once the host has nothing else to do.
    child.unref();
    void child.status.then((status) => {
      this.exit.resolve();
      if (!this.ended) this.fail(`Project runner exited with code ${status.code}`);
    });

    const tokenWriter = child.stdin.getWriter();
    await tokenWriter.write(new TextEncoder().encode(token));
    await tokenWriter.close();

    // One deadline covers connecting and presenting the token.
    const deadline = this.startDeadline();
    let frames: AsyncGenerator<unknown>;
    try {
      const connection = await Promise.race([listener.accept(), deadline.expired]);
      this.connection = connection;
      this.closeListener();

      frames = readRunnerFrames(connection);
      const hello = await Promise.race([frames.next(), deadline.expired]);
      if (
        hello.done || !isRecord(hello.value) || hello.value.type !== "hello" ||
        hello.value.token !== token
      ) {
        throw new RunnerStartError("did not present its token");
      }
    } finally {
      deadline.cancel();
    }
    return frames;
  }

  private startDeadline(): { expired: Promise<never>; cancel: () => void } {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new RunnerStartError("did not connect in time")),
        this.startTimeoutMs,
      );
    });
    // The deadline loses every race it is not needed for.
    expired.catch(() => {});
    return { expired, cancel: () => clearTimeout(timer) };
  }

  private send(message: unknown): void {
    const connection = this.connection;
    if (!connection || this.ended) return;
    let frame: Uint8Array;
    try {
      frame = encodeRunnerFrame(message);
    } catch (error) {
      this.fail("Project runner message could not be encoded", error);
      return;
    }
    this.writes = this.writes
      .then(() => writeAll(connection, frame))
      .catch((error) => this.fail("Project runner connection failed", error));
  }

  private fail(reason: string, error?: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = reason;
    this.runInContext(() => logger.warn(reason, error === undefined ? {} : { error }));
    this.release();
    this.onerror?.(new Event("error", { cancelable: true }));
  }

  private closeListener(): void {
    const listener = this.listener;
    this.listener = null;
    try {
      listener?.close();
    } catch {
      // Already closed.
    }
    // The control socket is only needed to accept the runner's connection.
    // The directory itself stays until the runner is released.
    if (this.socketDirectory && !this.ended) {
      Deno.remove(`${this.socketDirectory}/control.sock`).catch(() => {});
    }
  }

  private removeSocketDirectory(): void {
    const directory = this.socketDirectory;
    this.socketDirectory = null;
    if (directory) {
      this.cleanup = Deno.remove(directory, { recursive: true }).catch((error) => {
        this.runInContext(() =>
          logger.debug("Project runner socket directory was not removed", { error })
        );
      });
    }
  }

  private release(): void {
    try {
      this.child?.kill("SIGKILL");
      // A killed runner exits at once. Holding the host until it has lets
      // `closed` settle during shutdown.
      this.child?.ref();
    } catch {
      // The process has already exited.
    }
    this.child = null;
    try {
      this.connection?.close();
    } catch {
      // Already closed.
    }
    this.connection = null;
    this.closeListener();
    this.removeSocketDirectory();
    try {
      this.controlPort?.close();
    } catch {
      // Already closed.
    }
    this.controlPort = null;
  }
}
