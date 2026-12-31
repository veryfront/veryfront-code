/**
 * esbuild-backed implementation of the {@link Bundler} contract.
 *
 * Lazy-initializes the esbuild binary (including `deno compile` VFS
 * extraction) on first use. All options pass through to esbuild unchanged
 * because the {@link BundleOptions} shape was designed to be esbuild-compatible;
 * the only translation is converting {@link BundlerPlugin}s into esbuild
 * plugins via {@link toEsbuildPlugin}.
 *
 * @module extensions/ext-bundler-esbuild/esbuild-bundler
 */

import type { BuildResult, Message, OutputFile } from "esbuild";

import type {
  BuildContext,
  BundleOptions,
  BundleOutput,
  Bundler,
  BundleResult,
  BundlerMessage,
  Metafile,
  OnLoadArgs,
  OnLoadResult,
  TransformOptions,
  TransformResult,
} from "veryfront/extensions/bundler";
import { logger } from "veryfront/internal/utils/logger";
import { parseExtensionManifest } from "veryfront/extensions";
import { rebuildContextWithSignal } from "./context-build-lifecycle.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { createRequire } from "node:module";

import { compilerCommand } from "./compiler-command.ts";
import { ensureEsbuildBinary } from "./binary.ts";
import { type AnswerLimits, guardAnswers } from "./answer-guard.ts";
import { FileAccess } from "./file-access.ts";
import { ImportPatterns } from "./import-patterns.ts";
import { ShortLines } from "./short-lines.ts";
import { toEsbuildPlugin } from "./plugin-adapter.ts";
import { checkSource, needsSourceCheck, withoutWarnings } from "./source-check.ts";

// The loaded module includes service internals absent from esbuild's public declarations.
// deno-lint-ignore no-explicit-any
type EsbuildModule = any;

const ESBUILD_STOP_TIMEOUT_MS = 5_000;
const ESBUILD_SOURCE_DIAGNOSTIC = Symbol.for(
  "veryfront.bundler.esbuild-source-diagnostic",
);
const ArrayIsArray = Array.isArray;
const ObjectDefineProperty = Object.defineProperty;
const ObjectPrototypeHasOwnProperty = Object.prototype.hasOwnProperty;
const ReflectApply = Reflect.apply;
const ReflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
/**
 * Unexpected service-child deaths tolerated in one burst.
 *
 * The child can be killed by something outside the process (OOM-kill, a
 * container runtime signal). That is recoverable: esbuild respawns the
 * service once its module state is reset, so it must not poison the process
 * the way foreign ownership does. The budget keeps a crash-looping binary
 * from respawning forever. A quiet interval replenishes this budget.
 */
export const MAX_SERVICE_RESTARTS = 3;
/** A quiet interval restores the burst budget without restarting the adapter. */
const SERVICE_RESTART_COOLDOWN_MS = 5 * 60_000;
let lastUnexpectedServiceLoss: number | null = null;

function refreshServiceRestartBudget(): void {
  if (
    lastUnexpectedServiceLoss !== null &&
    performance.now() - lastUnexpectedServiceLoss >= SERVICE_RESTART_COOLDOWN_MS
  ) {
    remainingServiceRestarts = MAX_SERVICE_RESTARTS;
    // A later quiet interval can replenish a restart spent by delayed recovery.
    lastUnexpectedServiceLoss = performance.now();
  }
}

function restartBudgetError(): Error {
  return new Error(
    "[ext-bundler-esbuild] esbuild service exited unexpectedly too often; retry after the restart cooldown",
  );
}
/** How often work may run when the service was replaced. */
const MAX_ATTEMPTS = 4;
const childProcess = createRequire(import.meta.url)("node:child_process") as {
  spawn: typeof import("node:child_process").spawn;
};

interface EsbuildService {
  child: ChildProcess;
  closed: Promise<void>;
  expectedClose: boolean;
  lossRecorded?: boolean;
  /** The adapter ended this child because of an answer it could not read. */
  answerRefused?: boolean;
}

interface OperationScope {
  activeCount: number;
}

interface MappedBundleOptions {
  fileAccess: FileAccess;
  options: Record<string, unknown>;
  /** After the service was lost, esbuild itself schedules no callback. */
  activatePluginDisposals: (isServiceLost?: boolean) => void;
  disposePluginGeneration: () => Promise<void>;
  shortLines: ShortLines;
  importPatterns: ImportPatterns;
}

let esbuildModule: EsbuildModule | null = null;
let esbuildService: EsbuildService | null = null;
let esbuildOwnershipError: Error | null = null;
let esbuildShutdownError: Error | null = null;
let pluginDisposalError: Error | null = null;
let esbuildStopPromise: Promise<void> | null = null;
let esbuildServiceLost = false;
let esbuildServiceLostDetail = "";
let esbuildServiceLostToAnswer = false;
let refusedAnswers = 0;
let answerLimits: AnswerLimits | undefined;
let esbuildCommand: readonly string[] | null = null;
let remainingServiceRestarts = MAX_SERVICE_RESTARTS;
let esbuildServiceRecovery: Promise<void> | null = null;
let esbuildServiceGeneration = 0;
let serviceLossSpawnGuard: {
  guard: typeof childProcess.spawn;
  previous: typeof childProcess.spawn;
  foreignService: EsbuildService | null;
} | null = null;
let esbuildServiceForeignReplacement: EsbuildService | null = null;
let activeOperationCount = 0;
let activeOperationsIdle: Promise<void> = Promise.resolve();
let resolveActiveOperationsIdle: (() => void) | null = null;
let stopBarrierCount = 0;
let stopBarrierIdle: Promise<void> = Promise.resolve();
let resolveStopBarrierIdle: (() => void) | null = null;
const operationScopes = new AsyncLocalStorage<OperationScope>();

const OWNERSHIP_ERROR_MESSAGE =
  "[ext-bundler-esbuild] Cannot own an esbuild service started outside the module-wide adapter; restart the process and use only the Bundler contract";

const MAX_CAUSE_DETAIL_LENGTH = 200;
/** Absolute POSIX and Windows paths, reduced to a basename below. */
const ABSOLUTE_PATH_PATTERN = /(?:[A-Za-z]:)?(?:\/|\\\\)[^\s"']*/g;

function readOwnDataProperty(value: unknown, key: PropertyKey): unknown {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return undefined;
  }
  try {
    const descriptor = ReflectGetOwnPropertyDescriptor(value, key);
    if (
      descriptor !== undefined &&
      ReflectApply(ObjectPrototypeHasOwnProperty, descriptor, ["value"]) === true
    ) {
      return descriptor.value;
    }
  } catch {
    // A hostile proxy cannot provide trusted diagnostic evidence.
  }
  return undefined;
}

/**
 * Read esbuild's own diagnostic collection at the direct package boundary.
 *
 * esbuild exposes `errors` through an own accessor. Invoking that accessor is
 * safe only here, before the failure crosses into framework classification.
 */
function readTrustedEsbuildErrors(error: unknown): unknown {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) {
    return undefined;
  }
  try {
    const descriptor = ReflectGetOwnPropertyDescriptor(error, "errors");
    if (descriptor === undefined) return undefined;
    if (ReflectApply(ObjectPrototypeHasOwnProperty, descriptor, ["value"]) === true) {
      return descriptor.value;
    }
    const getter = readOwnDataProperty(descriptor, "get");
    return typeof getter === "function" ? ReflectApply(getter, error, []) : undefined;
  } catch {
    return undefined;
  }
}

function markEsbuildSourceDiagnostic(error: unknown): void {
  const diagnostics = readTrustedEsbuildErrors(error);
  if (!ArrayIsArray(diagnostics)) return;
  const length = readOwnDataProperty(diagnostics, "length");
  if (typeof length !== "number") return;
  for (let index = 0; index < length; index++) {
    const diagnostic = readOwnDataProperty(diagnostics, index);
    const location = readOwnDataProperty(diagnostic, "location");
    if (typeof location !== "object" || location === null) continue;
    try {
      ObjectDefineProperty(error, ESBUILD_SOURCE_DIAGNOSTIC, { value: true });
    } catch {
      // Non-extensible failures remain unmarked and classify as infrastructure.
    }
    return;
  }
}

/**
 * Reduce a cause to a single redacted line.
 *
 * The message is logged, so it must not carry a machine's filesystem layout:
 * a compiled runtime resolves esbuild under a temp directory, and spawn errors
 * quote that path verbatim. Keeping only the basename preserves what the reader
 * needs -- which binary or module failed -- without the surrounding layout. The
 * first line only, so a stack never reaches the message, and bounded so a large
 * esbuild diagnostic cannot dominate the log line.
 */
function describeCause(cause: unknown): string {
  if (cause === undefined) return "";
  const raw = cause instanceof Error ? cause.message : String(cause);
  const firstLine = raw.split("\n", 1)[0] ?? "";
  const withoutPaths = firstLine.replace(ABSOLUTE_PATH_PATTERN, (match) => {
    const parts = match.split(/[\/\\]/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1]! : match;
  });
  const detail = withoutPaths.trim().slice(0, MAX_CAUSE_DETAIL_LENGTH);
  return detail ? ` (underlying failure: ${detail})` : "";
}

/**
 * Latch the ownership failure, keeping whatever really went wrong.
 *
 * The latch is permanent, so the first call decides the error every later
 * operation sees. That call is often made before the operation settles, when no
 * cause is known yet; adopting the cause afterwards is what keeps the real
 * failure visible instead of reporting a lifecycle problem that may not be the
 * actual one. The cause is folded into the message because callers log
 * `error.message` and would otherwise never print the chain.
 */
function recordOwnershipError(cause?: unknown): Error {
  const existing = esbuildOwnershipError;
  if (!existing) {
    esbuildOwnershipError = new Error(
      `${OWNERSHIP_ERROR_MESSAGE}${describeCause(cause)}`,
      cause === undefined ? undefined : { cause },
    );
    return esbuildOwnershipError;
  }

  if (cause !== undefined && existing.cause === undefined) {
    existing.cause = cause;
    existing.message = `${OWNERSHIP_ERROR_MESSAGE}${describeCause(cause)}`;
  }
  return existing;
}

async function getEsbuild(): Promise<EsbuildModule> {
  await ensureEsbuildBinary();
  if (esbuildModule) return esbuildModule;
  esbuildModule = await import("esbuild");
  return esbuildModule;
}

function beginOperation(): void {
  if (activeOperationCount === 0) {
    activeOperationsIdle = new Promise<void>((resolve) => {
      resolveActiveOperationsIdle = resolve;
    });
  }
  activeOperationCount += 1;
}

function endOperation(): void {
  activeOperationCount -= 1;
  if (activeOperationCount !== 0) return;

  const resolve = resolveActiveOperationsIdle;
  resolveActiveOperationsIdle = null;
  activeOperationsIdle = Promise.resolve();
  resolve?.();
}

function enterStopBarrier(): void {
  if (stopBarrierCount === 0) {
    stopBarrierIdle = new Promise<void>((resolve) => {
      resolveStopBarrierIdle = resolve;
    });
  }
  stopBarrierCount += 1;
}

function leaveStopBarrier(): void {
  stopBarrierCount -= 1;
  if (stopBarrierCount !== 0) return;

  const resolve = resolveStopBarrierIdle;
  resolveStopBarrierIdle = null;
  stopBarrierIdle = Promise.resolve();
  resolve?.();
}

function createPluginDisposalBarrier(scope: OperationScope): {
  wrap: (callback: () => unknown) => () => void;
  activate: (isServiceLost?: boolean) => void;
  dispose: () => Promise<void>;
} {
  const callbacks: Array<{
    callback: () => unknown;
    scheduled: boolean;
    started: boolean;
    settled: boolean;
    settledPromise: Promise<void>;
    resolveSettled: () => void;
  }> = [];
  let activated = false;
  let holdingOperation = false;
  let disposalError: Error | null = null;

  const releaseIfSettled = (): void => {
    if (!holdingOperation || callbacks.some((callback) => !callback.settled)) return;
    holdingOperation = false;
    scope.activeCount -= 1;
    endOperation();
  };

  const settle = (callback: { settled: boolean; resolveSettled: () => void }): void => {
    if (callback.settled) return;
    callback.settled = true;
    callback.resolveSettled();
    releaseIfSettled();
  };

  const fail = (
    callback: { settled: boolean; resolveSettled: () => void },
    error: unknown,
  ): void => {
    if (!disposalError) {
      disposalError = new Error(
        "[ext-bundler-esbuild] Plugin disposal failed",
        { cause: error },
      );
    }
    if (!pluginDisposalError) pluginDisposalError = disposalError;
    settle(callback);
  };

  const start = (state: {
    callback: () => unknown;
    started: boolean;
    settled: boolean;
    resolveSettled: () => void;
  }): void => {
    if (state.started || state.settled) return;
    state.started = true;
    try {
      const result = state.callback();
      if (
        result !== null &&
        (typeof result === "object" || typeof result === "function") &&
        typeof (result as PromiseLike<unknown>).then === "function"
      ) {
        void Promise.resolve(result).then(
          () => settle(state),
          (error) => fail(state, error),
        );
      } else {
        settle(state);
      }
    } catch (error) {
      fail(state, error);
    }
  };

  return {
    wrap(callback) {
      let resolveSettled: () => void = () => {};
      const settledPromise = new Promise<void>((resolve) => {
        resolveSettled = resolve;
      });
      const state = {
        callback,
        scheduled: false,
        started: false,
        settled: false,
        settledPromise,
        resolveSettled,
      };
      callbacks.push(state);

      return () => {
        // The caller learns the result of the build first.
        if (activated) start(state);
        else state.scheduled = true;
      };
    },
    activate(isServiceLost = false) {
      if (activated) return;
      activated = true;
      if (callbacks.length === 0 || callbacks.every((callback) => callback.settled)) return;
      if (isServiceLost) {
        for (const callback of callbacks) callback.scheduled = true;
      }

      holdingOperation = true;
      beginOperation();
      scope.activeCount += 1;

      // esbuild 0.28 schedules disposal callbacks with zero-delay timers
      // before settling build/dispose. Queueing a sentinel after settlement
      // identifies callbacks that setup failures left unscheduled. Callbacks
      // that started async cleanup retain the operation until they settle.
      setTimeout(() => {
        for (const callback of callbacks) {
          if (callback.scheduled) start(callback);
          else if (!callback.started) settle(callback);
        }
        releaseIfSettled();
      }, 0);
    },
    async dispose() {
      const pending = callbacks.filter((callback) => !callback.settled);
      for (const callback of pending) start(callback);
      await Promise.all(pending.map((callback) => callback.settledPromise));
      if (disposalError) throw disposalError;
    },
  };
}

/**
 * Recover after the managed service child died unexpectedly (crash, OOM-kill).
 *
 * esbuild 0.28 keeps a dead service cached in its module state and rejects
 * every later call, so the reset must go through its `stop()`, which clears
 * that state and lets the next API call spawn a fresh child. This path only
 * runs for a child the adapter itself captured; a service started outside the
 * adapter is still latched permanently by {@link invokeEsbuild}. Recovery is
 * single-flight and waits for in-flight operations to drain: they fail with
 * esbuild's own error for the dead child and must not race the reset.
 */
function recoverLostService(): Promise<void> {
  esbuildServiceRecovery ??= (async () => {
    await activeOperationsIdle;
    if (!esbuildServiceLost) return;
    const foreignService = esbuildServiceForeignReplacement ??
      serviceLossSpawnGuard?.foreignService;
    if (foreignService) {
      const error = recordOwnershipError(
        new Error("esbuild service was replaced outside the module-wide adapter"),
      );
      uninstallServiceLossSpawnGuard();
      throw error;
    }
    refreshServiceRestartBudget();
    if (!esbuildServiceLostToAnswer && remainingServiceRestarts <= 0) {
      throw restartBudgetError();
    }
    uninstallServiceLossSpawnGuard();
    // The budget is for a binary that keeps crashing, not for an answer that nobody can read.
    if (!esbuildServiceLostToAnswer) remainingServiceRestarts -= 1;
    const detail = esbuildServiceLostDetail;
    const m = esbuildModule;
    esbuildModule = null;
    esbuildService = null;
    esbuildServiceLost = false;
    esbuildServiceLostToAnswer = false;
    try {
      await m?.stop();
    } catch {
      // Best effort: the child is already gone; stop() only resets state.
    }
    esbuildServiceGeneration += 1;
    console.warn(
      `[ext-bundler-esbuild] esbuild service exited unexpectedly (${detail}); restarting it (${remainingServiceRestarts} restart(s) left)`,
    );
  })().finally(() => {
    esbuildServiceRecovery = null;
  });
  return esbuildServiceRecovery;
}

async function runBundlerOperation<T>(
  operation: (scope: OperationScope) => Promise<T>,
  preferredScope?: OperationScope,
): Promise<T> {
  if (esbuildOwnershipError) throw esbuildOwnershipError;
  if (esbuildShutdownError) throw esbuildShutdownError;

  const inheritedScope = operationScopes.getStore();
  const isReentrant = inheritedScope !== undefined && inheritedScope.activeCount > 0;
  let stopBarrierEntered = false;
  if (!isReentrant) {
    while (esbuildStopPromise) await esbuildStopPromise;
    enterStopBarrier();
    stopBarrierEntered = true;
  }

  try {
    if (!isReentrant) {
      // A lost service is recovered before admission, so one child death costs
      // one restart instead of poisoning every later operation. The operation
      // already holds the stop barrier, so shutdown cannot complete in this
      // recovery gap and then leave the operation to spawn a new service.
      while (esbuildServiceLost) await recoverLostService();
    }

    // Admission is synchronous after the stop barrier check. This makes a stop
    // exclusive without serializing independent operations. Work re-entered by
    // an active plugin shares its live scope so shutdown cannot deadlock on it.
    const scope = preferredScope ?? (isReentrant ? inheritedScope : { activeCount: 0 });
    beginOperation();
    scope.activeCount += 1;
    try {
      return await operationScopes.run(scope, () => operation(scope));
    } finally {
      scope.activeCount -= 1;
      endOperation();
    }
  } finally {
    if (stopBarrierEntered) leaveStopBarrier();
  }
}

function isEsbuildServiceSpawn(spawnArgs: unknown[]): boolean {
  const args = spawnArgs[1];
  return Array.isArray(args) &&
    args.some((arg) => typeof arg === "string" && arg.startsWith("--service=")) &&
    args.includes("--ping");
}

function trackServiceChild(child: ChildProcess): EsbuildService {
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const service: EsbuildService = { child, closed, expectedClose: false };
  guardAnswers(child, () => {
    service.answerRefused = true;
    refusedAnswers += 1;
    recordUnexpectedManagedServiceLoss(service, null, "SIGKILL");
    child.kill("SIGKILL");
  }, answerLimits);
  const recordUnexpectedLoss = (exitCode: unknown, signalCode: unknown): void =>
    recordUnexpectedManagedServiceLoss(service, exitCode, signalCode);
  child.once("exit", recordUnexpectedLoss);
  child.once("close", (exitCode, signalCode) => {
    recordUnexpectedLoss(exitCode, signalCode);
    resolveClosed();
    if (esbuildService === service) esbuildService = null;
  });
  return service;
}

function recordUnexpectedManagedServiceLoss(
  service: EsbuildService,
  exitCode: unknown,
  signalCode: unknown,
): void {
  // An unexpected close of a child the adapter owns is a crash, not a
  // lifecycle violation; mark it recoverable instead of latching the
  // permanent ownership error.
  if (service.expectedClose || service.lossRecorded) return;
  service.lossRecorded = true;
  refreshServiceRestartBudget();
  // Only losses charged to the burst budget start its quiet interval.
  if (!service.answerRefused) lastUnexpectedServiceLoss = performance.now();
  esbuildServiceLost = true;
  esbuildServiceLostToAnswer = service.answerRefused === true;
  esbuildServiceLostDetail = esbuildServiceLostToAnswer
    ? "an answer could not be read"
    : `exit code ${exitCode}, signal ${signalCode}`;
  installServiceLossSpawnGuard();
}

function observeForeignServiceChild(child: ChildProcess): EsbuildService {
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const service = { child, closed, expectedClose: false };
  child.once("close", () => {
    resolveClosed();
  });
  return service;
}

function installServiceLossSpawnGuard(): void {
  if (serviceLossSpawnGuard) return;

  const previous = childProcess.spawn;
  const guard = ((...spawnArgs: unknown[]) => {
    const child = Reflect.apply(previous, childProcess, spawnArgs) as ChildProcess;
    if (isEsbuildServiceSpawn(spawnArgs)) {
      const foreignService = observeForeignServiceChild(child);
      esbuildServiceForeignReplacement = foreignService;
      serviceLossSpawnGuard!.foreignService = foreignService;
    }
    return child;
  }) as typeof childProcess.spawn;

  serviceLossSpawnGuard = { guard, previous, foreignService: null };
  childProcess.spawn = guard;
}

function uninstallServiceLossSpawnGuard(): void {
  const guard = serviceLossSpawnGuard;
  serviceLossSpawnGuard = null;
  if (guard && childProcess.spawn === guard.guard) childProcess.spawn = guard.previous;
}

/**
 * Keep lifecycle tracking tolerant of Node-compatible child-process shims.
 *
 * Native Node represents an active child with `null` exit fields. Some
 * compatible runtimes leave those fields undefined until the child exits.
 */
/** The ownership latch is module-wide; tests must clear it between cases. */
export function __resetOwnershipErrorForTests(): void {
  esbuildOwnershipError = null;
}

/** Test-only: limits for the answers of the next esbuild service. */
export function __setAnswerLimitsForTests(limits?: AnswerLimits): void {
  answerLimits = limits;
}

/** Test-only: how often the esbuild service was replaced. */
export function __getServiceGenerationForTests(): number {
  return esbuildServiceGeneration;
}

/** Crash-recovery state is module-wide; tests must reset it between cases. */
export function __resetServiceRecoveryForTests(): void {
  esbuildOwnershipError = null;
  esbuildServiceLost = false;
  esbuildServiceLostToAnswer = false;
  esbuildServiceLostDetail = "";
  esbuildServiceForeignReplacement = null;
  esbuildServiceGeneration = 0;
  remainingServiceRestarts = MAX_SERVICE_RESTARTS;
  lastUnexpectedServiceLoss = null;
  uninstallServiceLossSpawnGuard();
}

/** Exercise the latch without starting a real esbuild service. */
export function __recordOwnershipErrorForTests(cause?: unknown): Error {
  return recordOwnershipError(cause);
}

/** Exercise trusted esbuild diagnostic normalization without starting a service. */
export function __markEsbuildSourceDiagnosticForTests(error: unknown): void {
  markEsbuildSourceDiagnostic(error);
}

export function isLiveEsbuildServiceProcess(
  child: Pick<ChildProcess, "killed" | "exitCode" | "signalCode">,
): boolean {
  return !child.killed &&
    (child.exitCode === null || child.exitCode === undefined) &&
    (child.signalCode === null || child.signalCode === undefined);
}

function isLiveService(service: EsbuildService): boolean {
  return isLiveEsbuildServiceProcess(service.child);
}

function invokeEsbuild<T extends Promise<unknown>>(operation: () => T): T {
  const originalSpawn = childProcess.spawn;
  let capturedService: EsbuildService | null = null;
  let result: T;

  // esbuild does not expose its service child, and stop() resolves before that
  // child closes. esbuild 0.28 starts it synchronously with --service and
  // --ping, so keep interception to this operation and restore the shared
  // binding with compare-and-swap.
  const trackedSpawn = ((...spawnArgs: unknown[]) => {
    const isService = isEsbuildServiceSpawn(spawnArgs);
    const boundedArgs = isService
      ? (() => {
        const [executable, args, options] = spawnArgs as [string, string[], unknown];
        const [bounded, ...boundedArguments] = compilerCommand([executable, ...args]);
        return [bounded, boundedArguments, options];
      })()
      : spawnArgs;
    const child = Reflect.apply(originalSpawn, childProcess, boundedArgs) as ChildProcess;
    if (isService) {
      const service = trackServiceChild(child);
      const [executable, args] = spawnArgs as [string, string[]];
      esbuildCommand = [
        executable,
        ...args.filter((arg) => arg !== "--ping" && !arg.startsWith("--service=")),
      ];
      capturedService = service;
      esbuildService = service;
      if (childProcess.spawn === trackedSpawn) childProcess.spawn = originalSpawn;
    }
    return child;
  }) as typeof childProcess.spawn;
  childProcess.spawn = trackedSpawn;

  try {
    result = operation();
  } finally {
    if (childProcess.spawn === trackedSpawn) childProcess.spawn = originalSpawn;
  }

  const ownedService = capturedService ?? esbuildService;
  if (!ownedService || !isLiveService(ownedService)) {
    // A managed child that died out from under this operation is the
    // recoverable crash case handled by runBundlerOperation, not foreign
    // ownership; the operation surfaces esbuild's own error for the dead
    // child instead of latching the permanent one.
    if (esbuildServiceLost) return result;
    if (ownedService && ownedService === esbuildService) {
      recordUnexpectedManagedServiceLoss(
        ownedService,
        ownedService.child.exitCode,
        ownedService.child.signalCode,
      );
      return result;
    }
    // Latch synchronously so a concurrent operation cannot pass the admission
    // check in runBundlerOperation and drive esbuild while ownership is already
    // known to be invalid. The rejection handler still supplies the cause: the
    // latch is created without one here, and recordOwnershipError adopts the
    // first cause offered afterwards.
    recordOwnershipError();
    return result.then(
      () => {
        throw recordOwnershipError();
      },
      (cause) => {
        throw recordOwnershipError(cause);
      },
    ) as unknown as T;
  }

  return result;
}

async function waitForServiceClose(service: EsbuildService): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      reject(
        new Error(
          `[ext-bundler-esbuild] Timed out after ${ESBUILD_STOP_TIMEOUT_MS}ms waiting for the esbuild service to close`,
        ),
      );
    }, ESBUILD_STOP_TIMEOUT_MS);
  });

  try {
    await Promise.race([service.closed, timeout]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

function toMessage(m: Message): BundlerMessage {
  return {
    text: m.text,
    location: m.location ?? null,
    notes: m.notes,
    pluginName: m.pluginName,
    detail: m.detail,
  };
}

function toMessages(ms: Message[] | undefined): BundlerMessage[] {
  return (ms ?? []).map(toMessage);
}

function toOutput(f: OutputFile): BundleOutput {
  return {
    path: f.path,
    contents: f.contents,
    text: f.text,
    hash: f.hash,
  };
}

/** The command that starts esbuild, as esbuild itself resolved it. */
async function getEsbuildCommand(esbuild: EsbuildModule): Promise<readonly string[]> {
  if (!esbuildCommand) await invokeEsbuild(() => esbuild.transform("", {}));
  if (!esbuildCommand) throw new Error("[ext-bundler-esbuild] esbuild did not start");
  return compilerCommand(esbuildCommand, "check");
}

type RunInContext = ReturnType<typeof AsyncLocalStorage.snapshot>;

function mapOptions(
  options: BundleOptions,
  scope: OperationScope,
  esbuild: EsbuildModule,
  runInBuildContext: RunInContext,
): MappedBundleOptions {
  // These fields belong to the framework contract, not esbuild's BuildOptions.
  const {
    plugins,
    signal: _signal,
    typescriptDecoratorOptions,
    readableFolders: _readableFolders,
    hasLocalFiles = (options.readableFolders?.length ?? 0) > 0,
    ...rest
  } = options;
  // Messages are checked before they are printed.
  const mapped: Record<string, unknown> = { ...rest, logLevel: "silent" };
  if (typescriptDecoratorOptions !== undefined) {
    // Snapshot-backed projects cannot rely on esbuild reading a host tsconfig.
    // Preserve other raw settings while making the resolved project flag authoritative.
    type RawConfig = { compilerOptions?: Record<string, unknown> };
    const raw = typeof rest.tsconfigRaw === "string"
      ? parseExtensionManifest<RawConfig>(rest.tsconfigRaw, "jsonc", "tsconfigRaw")
      : rest.tsconfigRaw as RawConfig | undefined;
    mapped.tsconfigRaw = {
      ...raw,
      compilerOptions: {
        ...raw?.compilerOptions,
        experimentalDecorators: typescriptDecoratorOptions.experimentalDecorators,
      },
    };
  }
  const pluginDisposals = createPluginDisposalBarrier(scope);
  const fileAccess = new FileAccess(options);
  const shortLines = new ShortLines(
    { ...options, ...mapped },
    () => getEsbuildCommand(esbuild),
    (path) => fileAccess.allows(path),
  );
  const importPatterns = new ImportPatterns(
    { ...mapped, signal: options.signal },
    (request) => buildOnce(esbuild, request, options.signal),
    hasLocalFiles,
  );
  const prepare = async (result: OnLoadResult, args: OnLoadArgs) =>
    await importPatterns.ofPlugin(await shortLines.ofPlugin(result, args), args);
  // esbuild answers every build from one long-lived process, whose messages
  // arrive in the context of the build that started it. Plugins run in the
  // context of their own build instead.
  const runInOperationScope = <T>(callback: () => T): T =>
    runInBuildContext(() => operationScopes.run(scope, callback));
  mapped.plugins = [
    ...(options.bundle && !hasLocalFiles ? [importPatterns.plugin()] : []),
    ...(plugins ?? []).map((plugin) =>
      toEsbuildPlugin(
        plugin,
        runInOperationScope,
        pluginDisposals.wrap,
        async (result, args) => await prepare(await fileAccess.ofPlugin(result, args), args),
        (path) => shortLines.onResolved(path),
        (messages) => fileAccess.messages(messages),
        (args) => importPatterns.isMoved(args),
      )
    ),
    fileAccess.plugin(prepare),
    shortLines.plugin((result, args) => importPatterns.ofPlugin(result, args)),
  ];
  return {
    fileAccess,
    shortLines,
    importPatterns,
    options: mapped,
    activatePluginDisposals: pluginDisposals.activate,
    disposePluginGeneration: pluginDisposals.dispose,
  };
}

/** esbuild calls no plugin for the source that is part of the options. */
async function prepareStdin(
  { options, fileAccess, shortLines, importPatterns }: MappedBundleOptions,
): Promise<void> {
  if (!options.stdin) return;
  options.stdin = await importPatterns.ofOptions(
    await shortLines.ofOptions(fileAccess.ofOptions()),
  );
}

/** Print the messages of a build, as esbuild does. */
async function printMessages(
  esbuild: EsbuildModule,
  options: BundleOptions,
  errors: BundlerMessage[],
  warnings: BundlerMessage[],
): Promise<void> {
  const { logLevel = "warning", logLimit } = options as BundleOptions & { logLimit?: number };
  const kinds = [["error", errors], ["warning", logLevel === "error" ? [] : warnings]] as const;
  for (const [kind, messages] of kinds) {
    if (logLevel === "silent" || messages.length === 0) continue;
    const color = process.stderr.isTTY === true;
    const lines = await esbuild.formatMessages(
      messages.slice(0, logLimit === 0 ? undefined : logLimit),
      {
        kind,
        color,
      },
    ) as string[];
    process.stderr.write(lines.join(""));
  }
}

async function buildOnce(
  esbuild: EsbuildModule,
  options: Record<string, unknown>,
  signal: AbortSignal | undefined,
) {
  try {
    if (!signal) return await invokeEsbuild(() => esbuild.build(options));
    const buildContext = await invokeEsbuild(() => esbuild.context(options));
    return await rebuildContextWithSignal(buildContext, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

/** Run a build. Its messages only quote files that it may read. */
async function runBuild(
  esbuild: EsbuildModule,
  options: BundleOptions,
  { fileAccess }: MappedBundleOptions,
  build: () => Promise<BuildResult>,
): Promise<BundleResult> {
  try {
    const result = await build();
    const errors = await fileAccess.messages(toMessages(result.errors));
    const warnings = await fileAccess.messages(toMessages(result.warnings));
    await printMessages(esbuild, options, errors, warnings);
    return {
      outputFiles: (result.outputFiles ?? []).map(toOutput),
      warnings,
      errors,
      metafile: result.metafile as Metafile | undefined,
    };
  } catch (error) {
    // A build that was cancelled fails with the reason of the caller.
    if (!options.signal?.aborted) recordServiceLoss(error);
    await fileAccess.failure(error);
    const { errors, warnings } = error as Partial<BundleResult>;
    // A failure to print must not hide why the build failed.
    if (errors && warnings) {
      await printMessages(esbuild, options, errors, warnings).catch(() => {});
    }
    throw error;
  }
}

/** Log a failure with a very large file. The text is fixed, and names no file or source. */
function logLargeFileFailure(error: unknown): void {
  const errors = (error as { errors?: { text?: unknown }[] } | null)?.errors;
  if (!Array.isArray(errors)) return;
  const isExport = errors.some((item) => String(item?.text).startsWith("No matching export"));
  logger.warn("[ext-bundler-esbuild] Build with a very large file failed", {
    reason: isExport ? "missing-export" : "other",
  });
}

/** Transform a source, and check a very large one first. */
async function transformSource(esbuild: EsbuildModule, options: TransformOptions) {
  const { code, ...rest } = options;
  if (needsSourceCheck(code)) {
    await checkSource(await getEsbuildCommand(esbuild), code, rest).catch((error: unknown) => {
      logLargeFileFailure(error);
      throw error;
    });
    rest.logOverride = withoutWarnings(rest.logOverride);
  }
  return await invokeEsbuild(() => esbuild.transform(code, rest));
}

/** Repeat work after the service was replaced. */
async function retryAfterRefusedAnswer<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1;; attempt++) {
    const refused = refusedAnswers;
    try {
      return await work();
    } catch (error) {
      const wasStopped = error instanceof Error &&
        /The service (was stopped|is no longer running)/.test(error.message);
      const isNested = (operationScopes.getStore()?.activeCount ?? 0) > 0;
      if (!wasStopped || isNested || refused === refusedAnswers || attempt >= MAX_ATTEMPTS) {
        throw error;
      }
    }
  }
}

/** Record that the service is lost as soon as it is known, before the events of its process. */
function recordServiceLoss(error?: unknown): void {
  const service = esbuildService;
  if (!service) return;
  const isStopped = error instanceof Error &&
    /^The service (?:was stopped|is no longer running)/.test(error.message);
  if (!isStopped && isLiveService(service)) return;
  const { exitCode, signalCode } = service.child;
  recordUnexpectedManagedServiceLoss(service, exitCode, signalCode);
}

async function finalizePluginDisposals(mapped: MappedBundleOptions): Promise<void> {
  await mapped.importPatterns.dispose();
  recordServiceLoss();
  mapped.activatePluginDisposals(esbuildServiceLost);
}

/**
 * esbuild-backed {@link Bundler} implementation.
 *
 * Every instance coordinates through one module-wide service lifecycle. Raw
 * asynchronous esbuild calls must not share the same module in this process.
 */
export class EsbuildBundler implements Bundler {
  async bundle(options: BundleOptions): Promise<BundleResult> {
    return retryAfterRefusedAnswer(() =>
      runBundlerOperation(async (scope) => {
        const esbuild = await getEsbuild();
        const mapped = mapOptions(options, scope, esbuild, AsyncLocalStorage.snapshot());
        const signal = options.signal;
        try {
          signal?.throwIfAborted();
          await prepareStdin(mapped);

          const build = () => buildOnce(esbuild, mapped.options, signal);
          const result = await runBuild(esbuild, options, mapped, build);
          signal?.throwIfAborted();
          return result;
        } catch (error) {
          if (mapped.shortLines.hasLargeFiles) logLargeFileFailure(error);
          throw error;
        } finally {
          await finalizePluginDisposals(mapped);
        }
      })
    );
  }

  async transform(options: TransformOptions): Promise<TransformResult> {
    return retryAfterRefusedAnswer(() =>
      runBundlerOperation(async () => {
        const esbuild = await getEsbuild();
        const result = await transformSource(esbuild, options).catch((error: unknown) => {
          markEsbuildSourceDiagnostic(error);
          throw error;
        });
        return {
          code: result.code,
          map: result.map,
          warnings: toMessages(result.warnings).map((m) => m.text),
        };
      })
    );
  }

  async context(options: BundleOptions): Promise<BuildContext> {
    return runBundlerOperation(async (contextScope) => {
      const esbuild = await getEsbuild();
      // Later generations keep the context of the caller that created the first.
      const runInBuildContext = AsyncLocalStorage.snapshot();
      const mapContextOptions = () => mapOptions(options, contextScope, esbuild, runInBuildContext);
      let mapped = mapContextOptions();
      const start = async (current: EsbuildModule, next: MappedBundleOptions) => {
        await prepareStdin(next);
        return await invokeEsbuild(() => current.context(next.options)).catch(
          async (error: unknown) => {
            recordServiceLoss(error);
            await next.fileAccess.failure(error);
            throw error;
          },
        );
      };
      let ctx = await start(esbuild, mapped).catch(
        async (error: unknown) => {
          await finalizePluginDisposals(mapped);
          throw error;
        },
      );
      let contextGeneration = esbuildServiceGeneration;
      let contextRefresh: Promise<void> | null = null;
      const currentContext = async () => {
        if (contextGeneration === esbuildServiceGeneration) return ctx;
        contextRefresh ??= (async () => {
          if (contextGeneration === esbuildServiceGeneration) return;
          await mapped.importPatterns.dispose();
          await mapped.disposePluginGeneration();
          const nextMapped = mapContextOptions();
          const currentEsbuild = await getEsbuild();
          ctx = await start(currentEsbuild, nextMapped).catch(
            async (error: unknown) => {
              await finalizePluginDisposals(nextMapped);
              mapped = mapContextOptions();
              throw error;
            },
          );
          mapped = nextMapped;
          contextGeneration = esbuildServiceGeneration;
        })().finally(() => {
          contextRefresh = null;
        });
        await contextRefresh;
        return ctx;
      };
      const rebuild = async () => {
        const context = await currentContext();
        const current = await getEsbuild();
        return await runBuild(current, options, mapped, () => context.rebuild()).catch(
          (error: unknown) => {
            if (mapped.shortLines.hasLargeFiles) runInBuildContext(logLargeFileFailure, error);
            throw error;
          },
        );
      };
      return {
        rebuild: () => retryAfterRefusedAnswer(() => runBundlerOperation(rebuild, contextScope)),
        cancel: () =>
          runBundlerOperation(async () => {
            await (await currentContext()).cancel();
          }, contextScope),
        dispose: () =>
          runBundlerOperation(async () => {
            try {
              if (contextGeneration === esbuildServiceGeneration) await ctx.dispose();
            } finally {
              await mapped.importPatterns.dispose();
              if (contextGeneration === esbuildServiceGeneration) {
                mapped.activatePluginDisposals();
              } else {
                await mapped.disposePluginGeneration();
              }
            }
          }, contextScope),
      };
    });
  }

  async stop(): Promise<void> {
    if ((operationScopes.getStore()?.activeCount ?? 0) > 0) {
      throw new Error(
        "[ext-bundler-esbuild] Cannot stop the esbuild service from an active bundler operation",
      );
    }

    if (esbuildStopPromise) {
      await esbuildStopPromise;
      return;
    }

    const stopping = (async () => {
      await stopBarrierIdle;
      await activeOperationsIdle;

      if (
        esbuildServiceLost &&
        (esbuildServiceForeignReplacement ?? serviceLossSpawnGuard?.foreignService)
      ) {
        const error = recordOwnershipError(
          new Error("esbuild service was replaced outside the module-wide adapter"),
        );
        uninstallServiceLossSpawnGuard();
        throw error;
      }
      refreshServiceRestartBudget();
      if (
        esbuildServiceLost && !esbuildServiceLostToAnswer && remainingServiceRestarts <= 0
      ) {
        throw restartBudgetError();
      }
      let chargedLostService = false;
      if (esbuildServiceLost) {
        if (!esbuildServiceLostToAnswer) remainingServiceRestarts -= 1;
        chargedLostService = true;
        uninstallServiceLossSpawnGuard();
      }

      const m = esbuildModule;
      const trackedService = esbuildService;
      if (
        trackedService && !trackedService.expectedClose && !isLiveService(trackedService) &&
        remainingServiceRestarts <= 0 && !chargedLostService
      ) {
        // A dead managed child within the restart budget is a crash, which a
        // stop resets anyway; only an exhausted budget still means giving up.
        throw restartBudgetError();
      }
      const ownershipError = esbuildOwnershipError;
      const disposalError = pluginDisposalError;
      if (!m) {
        if (ownershipError) throw ownershipError;
        if (esbuildShutdownError) throw esbuildShutdownError;
        if (disposalError) {
          pluginDisposalError = null;
          throw disposalError;
        }
        return;
      }
      const service = esbuildService ?? trackedService;

      if (service) {
        service.expectedClose = true;
        service.child.ref();
      }
      try {
        await m.stop();
        if (service) await waitForServiceClose(service);
      } catch (error) {
        const shutdownError = error instanceof Error
          ? error
          : new Error("[ext-bundler-esbuild] Failed to stop the esbuild service", {
            cause: error,
          });
        esbuildShutdownError = shutdownError;
        if (service) {
          void service.closed.then(() => {
            if (esbuildShutdownError === shutdownError) esbuildShutdownError = null;
          });
        }
        throw shutdownError;
      } finally {
        service?.child.unref();
      }

      if (ownershipError) {
        throw new Error(
          "[ext-bundler-esbuild] Cannot verify closure of an externally owned esbuild service; restart the process",
          { cause: ownershipError },
        );
      }

      if (esbuildModule === m) esbuildModule = null;
      if (esbuildService === service) esbuildService = null;
      esbuildShutdownError = null;
      // A clean stop resets esbuild's module state, so a pending crash needs
      // no recovery pass anymore.
      esbuildServiceLost = false;
      esbuildServiceLostToAnswer = false;

      if (disposalError) {
        if (pluginDisposalError === disposalError) pluginDisposalError = null;
        throw disposalError;
      }
    })();
    esbuildStopPromise = stopping;

    try {
      await stopping;
    } finally {
      if (Object.is(esbuildStopPromise, stopping)) esbuildStopPromise = null;
    }
  }
}
