/**
 * Keeps esbuild's messages short for very large generated files.
 *
 * Such files first go through a short-lived esbuild process that reports one
 * error at most.
 *
 * @module extensions/ext-bundler-esbuild/source-check
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { CheckRetries } from "./check-retries.ts";
import { type ChildProcess, spawn } from "node:child_process";
import process from "node:process";
import { resolve as resolvePath } from "node:path";
import { compiledCheck } from "./compiled-check.ts";
import { runCheckSupervisor } from "./check-supervisor.mjs";
import { isDeno, isDenoCompiled } from "./runtime.ts";

/** The most that the messages of one unchecked file may take. */
const MAX_MESSAGE_SIZE = 64 * 1024 * 1024;
/** What a message takes besides its source line. */
const MESSAGE_OVERHEAD = 200;
const MAX_CONCURRENT_CHECKS = 4;
/** A check that takes longer gives its place to the next one. */
const SLOW_CHECK_MS = 2_000;
const MAX_SLOW_CHECKS = 4;
/** Files without errors take less than a second per 1,000,000 characters. */
const CHECK_TIMEOUT_MS = 5_000;
const CHARACTERS_PER_MS = 250;
/** Lets a check that ended while this process was busy still report its result. */
const LATE_RESULT_MS = 500;
const MAX_CHECK_MESSAGE = 16 * 1024;
/** Bound replies independently of source size: printing expands nested statements. */
const MAX_CHECK_OUTPUT = 64 * 1024 * 1024;
const MAX_READY_MESSAGE = 32;

/** Every warning that esbuild 0.28 can report. */
const WARNINGS =
  "assert-to-with assert-type-json assign-to-constant assign-to-define assign-to-import bigint " +
  "call-import-namespace class-name-will-throw commonjs-variable-in-esm delete-super-property " +
  "direct-eval duplicate-case duplicate-class-member duplicate-object-key empty-import-meta " +
  "equals-nan equals-negative-zero equals-new-object html-comment-in-js impossible-typeof " +
  "indirect-require private-name-will-throw semicolon-after-return suspicious-boolean-not " +
  "suspicious-define suspicious-logical-operator suspicious-nullish-coalescing " +
  "this-is-undefined-in-esm unsupported-dynamic-import unsupported-jsx-comment unsupported-regexp " +
  "unsupported-require-call css-syntax-error invalid-@charset invalid-@import invalid-@layer " +
  "invalid-calc js-comment-in-css undefined-composes-from unsupported-@charset " +
  "unsupported-@namespace unsupported-css-property unsupported-css-nesting ambiguous-reexport " +
  "different-path-case empty-glob ignored-bare-import ignored-dynamic-import import-is-undefined " +
  "require-resolve-not-external invalid-source-mappings missing-source-map " +
  "unsupported-source-map-comment package.json tsconfig.json";

/** Leaves out all warnings. */
const NO_WARNINGS: Readonly<Record<string, "silent">> = Object.fromEntries(
  WARNINGS.split(" ").map((name) => [name, "silent" as const]),
);

/**
 * A file that esbuild must not compile. Shaped like esbuild's own failure.
 *
 * Without a place in the source, the file itself may be fine. Callers then try
 * again later, as they do when esbuild itself fails.
 */
export class SourceCheckError extends Error {
  readonly errors: {
    text: string;
    location: { file: string; line: number; column: number; lineText: string } | null;
    notes: [];
  }[];
  readonly warnings: [] = [];
  /** The settings file, such as a tsconfig.json, that the error is about. */
  settingsFile?: string;

  constructor(text: string, file = "<stdin>", place?: { line: number; column: number }) {
    const position = place ? `${place.line}:${place.column}:` : "";
    super(`${file}:${position} ERROR: ${text}`);
    this.name = "SourceCheckError";
    this.errors = [{ text, location: place ? { file, ...place, lineText: "" } : null, notes: [] }];
  }
}

/** The messages that the caller made an error. */
export function onlyErrors(logOverride: unknown): Record<string, string> {
  const levels = Object.entries((logOverride ?? {}) as Record<string, string>);
  return Object.fromEntries(levels.filter(([, level]) => level === "error"));
}

/** Leave out warnings, and keep what the caller made an error. */
export function withoutWarnings(logOverride: unknown): Record<string, string> {
  return { ...NO_WARNINGS, ...onlyErrors(logOverride) };
}

/** The settings of a transform or build that decide how esbuild reads a file. */
export interface CheckOptions {
  target?: unknown;
  supported?: unknown;
  jsx?: unknown;
  jsxFactory?: unknown;
  jsxFragment?: unknown;
  jsxImportSource?: unknown;
  jsxDev?: unknown;
  jsxSideEffects?: unknown;
  logOverride?: unknown;
  tsconfigRaw?: unknown;
}

/**
 * The settings of a transform that a check leaves out. They decide how the
 * output and the messages look, but not whether a file has an error.
 */
export const UNCHECKED_SETTINGS: ReadonlySet<string> = new Set(
  ("absPaths color logLevel logLimit sourcefile banner charset footer legalComments lineLimit " +
    "mangleCache sourceRoot sourcemap sourcesContent").split(" "),
);

function longestLine(code: string): number {
  let longest = 0;
  let start = 0;
  for (let end = code.indexOf("\n"); end !== -1; end = code.indexOf("\n", start)) {
    longest = Math.max(longest, end - start);
    start = end + 1;
  }
  return Math.max(longest, code.length - start);
}

/**
 * About the most that messages for this file can take. A statement with an
 * error has two characters or more, and its message can hold two lines.
 */
export function messageSize(code: string): number {
  return code.length * longestLine(code);
}

/** Whether the messages for this file could get very large. */
export function needsSourceCheck(code: string): boolean {
  if (code.length * (code.length + MESSAGE_OVERHEAD) <= MAX_MESSAGE_SIZE) return false;
  return messageSize(code) + code.length * MESSAGE_OVERHEAD > MAX_MESSAGE_SIZE;
}

let runningChecks = 0;
let slowChecks = 0;
const waitingChecks: { size: number; start: () => void }[] = [];

let isOldestNext = false;

/** Wait for a place. The smallest and the oldest file take turns, so that no file waits long. */
async function takeCheckPlace(size: number, signal?: AbortSignal): Promise<() => void> {
  if (runningChecks >= MAX_CONCURRENT_CHECKS) {
    const hasPlace = await new Promise<boolean>((resolve) => {
      const start = () => {
        signal?.removeEventListener("abort", leave);
        resolve(true);
      };
      const check = { size, start };
      const leave = () => {
        waitingChecks.splice(waitingChecks.indexOf(check), 1);
        resolve(false);
      };
      signal?.addEventListener("abort", leave, { once: true });
      waitingChecks.push(check);
    });
    if (!hasPlace) signal!.throwIfAborted();
  } else runningChecks += 1;
  return () => {
    let next = 0;
    if (!isOldestNext) {
      waitingChecks.forEach(({ size }, index) => {
        if (size < waitingChecks[next]!.size) next = index;
      });
    }
    isOldestNext = !isOldestNext;
    const [check] = waitingChecks.splice(next, 1);
    if (check) check.start();
    else runningChecks -= 1;
  };
}

/** The command line options that decide how esbuild reads a file. */
export function parserArguments(options: CheckOptions): string[] {
  const args: string[] = [];
  const { target, tsconfigRaw } = options;
  const add = (name: string, value: unknown) => {
    if (typeof value === "string") args.push(`--${name}=${value}`);
  };
  add("target", Array.isArray(target) ? target.join(",") : target);
  add("jsx", options.jsx);
  add("jsx-factory", options.jsxFactory);
  add("jsx-fragment", options.jsxFragment);
  add("jsx-import-source", options.jsxImportSource);
  if (options.jsxDev === true) args.push("--jsx-dev");
  if (options.jsxSideEffects === true) args.push("--jsx-side-effects");
  args.push(...keyedArguments("supported", options.supported));
  add("tsconfig-raw", typeof tsconfigRaw === "object" ? JSON.stringify(tsconfigRaw) : tsconfigRaw);
  return args;
}

/**
 * The command line options for a transform. esbuild reports some errors only
 * with certain settings, such as `minify`.
 */
export function compileArguments(options: Readonly<Record<string, unknown>>): string[] {
  const args = parserArguments(options);
  const texts = {
    loader: "loader",
    format: "format",
    globalName: "global-name",
    platform: "platform",
  };
  for (const [key, name] of Object.entries(texts)) {
    if (typeof options[key] === "string") args.push(`--${name}=${options[key]}`);
  }
  const switches = {
    ignoreAnnotations: "ignore-annotations",
    keepNames: "keep-names",
    minify: "minify",
    minifyIdentifiers: "minify-identifiers",
    minifySyntax: "minify-syntax",
    minifyWhitespace: "minify-whitespace",
  };
  for (const [key, name] of Object.entries(switches)) {
    if (options[key] === true) args.push(`--${name}`);
  }
  for (const [key, name] of [["mangleProps", "mangle-props"], ["reserveProps", "reserve-props"]]) {
    const pattern = options[key!];
    if (!(pattern instanceof RegExp)) continue;
    const flags = pattern.flags && `(?${pattern.flags})`;
    args.push(`--${name}=${flags}${pattern.source}`);
  }
  const { drop, dropLabels, mangleQuoted, pure } = options;
  if (mangleQuoted !== undefined) args.push(`--mangle-quoted=${mangleQuoted}`);
  // This keeps the check fast and doesn't change which errors it finds.
  const treeShaking = options.minify === true || options.minifySyntax === true ||
    options.treeShaking;
  if (treeShaking !== undefined) args.push(`--tree-shaking=${treeShaking}`);
  for (const name of (drop ?? []) as string[]) args.push(`--drop:${name}`);
  for (const name of (pure ?? []) as string[]) args.push(`--pure:${name}`);
  const labels = (dropLabels ?? []) as string[];
  if (labels.length > 0) args.push(`--drop-labels=${labels.join(",")}`);
  args.push(...keyedArguments("define", options.define));
  return args;
}

export function keyedArguments(name: string, values: unknown): string[] {
  return Object.entries(values ?? {}).map(([key, value]) => `--${name}:${key}=${value}`);
}

export interface CheckRun {
  command: readonly string[];
  args: string[];
  /** The source, unless the arguments name a file. */
  code?: string;
  /** The number of characters. */
  size: number;
  file?: string;
  cwd?: string;
  signal?: AbortSignal;
  /** Return what esbuild prints. */
  output?: boolean;
}

function supervisorCommand(command: readonly string[], inputBytes: number): string[] {
  if (isDenoCompiled) return [...command];
  const source = `import process from "node:process";
import { resolve as resolvePath } from "node:path"; await (${runCheckSupervisor.toString()})(typeof Deno !== "undefined" ? Deno.args : process.argv.slice(1), ${inputBytes}, ${process.pid});`;
  return isDeno
    ? [
      process.execPath,
      "eval",
      "--no-config",
      "--no-lock",
      "--node-modules-dir=none",
      source,
      ...command,
    ]
    : [process.execPath, "--input-type=module", "--eval", source, ...command];
}

const checkRetries = new CheckRetries();

/** Include the current disk identity without retaining another copy of the source. */
async function retryKey(run: CheckRun): Promise<string | undefined> {
  let input = run.code;
  if (input === undefined) {
    // Disk checks name their actual input first; file can instead name its diagnostic alias.
    const path = run.args[0];
    if (!run.file || !path || path.startsWith("--")) return;
    try {
      const current = await stat(resolvePath(run.cwd ?? process.cwd(), path), { bigint: true });
      input = [current.dev, current.ino, current.size, current.mtimeNs, current.ctimeNs].join(":");
    } catch {
      // Let the compiler report inaccessible or missing input through its normal path.
      return;
    }
  }
  return createHash("sha256")
    .update(
      JSON.stringify([
        run.command,
        run.args,
        resolvePath(run.cwd ?? process.cwd()),
        !!run.output,
        run.code === undefined,
      ]),
    )
    .update("\0")
    .update(input)
    .digest("hex");
}

/** Run esbuild for one file in a process of its own. */
export async function runCheck(run: CheckRun): Promise<string> {
  const { command: [executable, ...prefix], file, signal } = run;
  signal?.throwIfAborted();
  let key: string | undefined;
  const leavePlace = await takeCheckPlace(run.size, signal);
  let hasPlace = true;
  let isSlow = false;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let child: ChildProcess | undefined;
  let abort: (() => void) | undefined;
  let closed: Promise<void> | undefined;
  const compiledSupervisor = isDenoCompiled && process.platform !== "win32";
  let cleanupInput: (() => void) | undefined;
  let checkPid: number | undefined;
  let exited = false;
  let cleaningUp = false;
  const stop = () => {
    if (!child?.pid) return;
    try {
      if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
      else if (checkPid) process.kill(checkPid, "SIGKILL");
    } catch { /* The check has already ended. */ }
    if (!exited) child.kill("SIGKILL");
  };
  try {
    signal?.throwIfAborted();
    // Inspect disk identity after admission, including edits made while this waited.
    key = await retryKey(run);
    signal?.throwIfAborted();
    // Recheck after admission: earlier queued work may have failed while this waited.
    if (key && checkRetries.has(key)) {
      throw new SourceCheckError("Source check retry is cooling down. Try again later.", file);
    }
    const printed = await new Promise<string | undefined>((resolve, reject) => {
      let output: Buffer | undefined;
      let outputBytes = 0;
      let refusedOutput = false;
      let message = "";
      const refuseOutput = (text: string) => {
        if (refusedOutput) return;
        refusedOutput = true;
        output = undefined;
        reject(new SourceCheckError(text, file));
      };
      const tooSlow = () =>
        reject(new SourceCheckError("The file takes too long to compile.", file));
      const command = [
        executable!,
        ...prefix,
        "--log-level=error",
        "--log-limit=1",
        "--color=false",
        ...run.args,
      ];
      const compiled = compiledSupervisor ? compiledCheck(command, run.code ?? "") : undefined;
      cleanupInput = compiled?.cleanup;
      const [supervisor, ...args] = compiled?.command ??
        supervisorCommand(command, Buffer.byteLength(run.code ?? ""));
      child = spawn(
        supervisor!,
        args,
        {
          cwd: run.cwd,
          windowsHide: true,
          // Keep the check addressable even if its supervisor exits first.
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      child.once("exit", () => {
        exited = true;
        stop();
      });
      // Some runtimes emit error without close when spawn fails.
      closed = new Promise<void>((done) => {
        child!.once("error", (error) => {
          done();
          reject(new Error("Unable to start source check.", { cause: error }));
        });
        child!.once("close", () => done());
      });
      const startClock = () => {
        clearTimeout(slowTimer);
        clearTimeout(timeout);
        slowTimer = setTimeout(() => {
          if (isSlow || !hasPlace || slowChecks >= MAX_SLOW_CHECKS) return;
          slowChecks += 1;
          isSlow = true;
          hasPlace = false;
          leavePlace();
        }, SLOW_CHECK_MS);
        timeout = setTimeout(() => {
          timeout = setTimeout(tooSlow, LATE_RESULT_MS);
        }, CHECK_TIMEOUT_MS + run.size / CHARACTERS_PER_MS);
      };
      // Startup is bounded separately. The ready byte starts the compiler's clock.
      startClock();
      let ready = "";
      child.stdout?.on("data", (chunk: Uint8Array) => {
        if (refusedOutput) return;
        let data = Buffer.from(chunk);
        if ((!isDenoCompiled || compiledSupervisor) && !checkPid) {
          const end = data.indexOf(10);
          if (ready.length + (end < 0 ? data.length : end) > MAX_READY_MESSAGE) {
            refuseOutput("Invalid source check readiness.");
            return;
          }
          if (end < 0) {
            ready += data.toString("utf8");
            return;
          }
          ready += data.subarray(0, end).toString("utf8");
          const pid = Number(ready);
          if (!Number.isSafeInteger(pid) || pid <= 0) {
            reject(new Error("Invalid source check readiness."));
            return;
          }
          checkPid = pid;
          startClock();
          data = data.subarray(end + 1);
        }
        if (run.output) {
          if (data.length > MAX_CHECK_OUTPUT - outputBytes) {
            refuseOutput("Source check output exceeds its limit.");
            return;
          }
          if (data.length > 0) {
            // Grow geometrically, keeping both capacity and bookkeeping bounded.
            const needed = outputBytes + data.length;
            if (!output || needed > output.length) {
              const capacity = Math.min(
                MAX_CHECK_OUTPUT,
                Math.max(64 * 1024, needed, (output?.length ?? 0) * 2),
              );
              const grown = Buffer.alloc(capacity);
              output?.copy(grown, 0, 0, outputBytes);
              output = grown;
            }
            data.copy(output, outputBytes);
            outputBytes += data.length;
          }
        }
      });
      abort = () => resolve(undefined);
      signal?.addEventListener("abort", abort, { once: true });
      child.stdin?.on("error", () => {
        // The process ended before it read everything. Its exit code tells why.
      });
      child.stderr?.on("data", (chunk: Uint8Array) => {
        if (message.length < MAX_CHECK_MESSAGE) {
          message += Buffer.from(chunk).toString("utf8").slice(
            0,
            MAX_CHECK_MESSAGE - message.length,
          );
        }
      });
      child.once("close", (exitCode, signalName) => {
        if (exitCode === 0) return resolve(output?.toString("utf8", 0, outputBytes) ?? "");
        if (key && signalName && !cleaningUp && !signal?.aborted) checkRetries.record(key);
        // The command line adds the id of the message, such as "[assign-to-constant]".
        const text = /\[ERROR\] ([^\n]{1,300})/.exec(message)?.[1]?.replace(/ \[[\w@.-]+\]$/, "");
        const place = /\n {4}([^\n]*):(\d+):(\d+):\n/.exec(message);
        if (!text) {
          reject(
            new SourceCheckError(`Source check ended with ${exitCode ?? signalName}`, file),
          );
          return;
        }
        const position = place && { line: Number(place[2]), column: Number(place[3]) };
        const error = new SourceCheckError(text, file, position ?? undefined);
        const inFolder = (path: string) => resolvePath(run.cwd ?? process.cwd(), path);
        const named = place && inFolder(place[1]!);
        const sources = [file ?? "<stdin>", run.args[0] ?? "", "<stdin>"].map(inFolder);
        if (named && !sources.includes(named)) error.settingsFile = named;
        reject(error);
      });
      if (isDenoCompiled && !compiledSupervisor) child.stdin?.end(run.code ?? "");
      // Establish lazy runtime pipes without ending the lifetime control stream.
      else child.stdin?.write(compiledSupervisor ? " " : run.code ?? "");
    });
    if (printed === undefined) signal!.throwIfAborted();
    return printed!;
  } finally {
    cleaningUp = true;
    clearTimeout(slowTimer);
    clearTimeout(timeout);
    if (abort) signal?.removeEventListener("abort", abort);
    // Closing the control pipe asks the supervisor to kill and reap the check.
    // Killing the supervisor directly would leave its compiler behind.
    child?.stdin?.destroy();
    if (isDenoCompiled && !compiledSupervisor) stop();
    const fallback = setTimeout(stop, 500);
    const release = () => {
      clearTimeout(fallback);
      cleanupInput?.();
      if (isSlow) slowChecks -= 1;
      if (hasPlace) leavePlace();
    };
    // Cancellation settles promptly, but admission waits for the child to be reaped.
    if (closed) void closed.then(release);
    else release();
  }
}

/** Reject a file with errors, without the cost of reporting all of them. */
export async function checkSource(
  command: readonly string[],
  code: string,
  options: Readonly<Record<string, unknown>>,
): Promise<void> {
  const { logOverride, sourcefile } = options;
  const args = [
    ...compileArguments({ ...options, loader: options.loader ?? "js" }),
    ...keyedArguments("log-override", withoutWarnings(logOverride)),
  ];
  const file = typeof sourcefile === "string" ? sourcefile : undefined;
  await runCheck({ command, args, code, size: code.length, file });
}
