import { privateJsonStringify } from "#veryfront/security/private-json.ts";
import { AGENT_ERROR } from "#veryfront/errors";
import {
  assertRunControlAuthority,
  type VerifiedRunControlAuthority,
} from "./run-control-authority.ts";

/** Public API contract for run session status. */
export type RunSessionStatus = "running" | "waiting" | "completed" | "cancelled" | "failed";

/** Error shape for run cancelled. */
export class RunCancelledError extends Error {
  constructor(message = "Run cancelled") {
    super(message);
    this.name = "RunCancelledError";
  }
}

/** Error shape for run already exists. */
export class RunAlreadyExistsError extends Error {
  constructor(runId: string) {
    super(`Run "${runId}" is already active`);
    this.name = "RunAlreadyExistsError";
  }
}

/** Error shape for run not active. */
export class RunNotActiveError extends Error {
  constructor(runId: string) {
    super(`Run "${runId}" is not active`);
    this.name = "RunNotActiveError";
  }
}

/** Error shape for wait not pending. */
export class WaitNotPendingError extends Error {
  constructor(runId: string, waitKey: string) {
    super(`Run "${runId}" is not waiting for "${waitKey}"`);
    this.name = "WaitNotPendingError";
  }
}

/** Error shape for wait conflict. */
export class WaitConflictError extends Error {
  constructor(runId: string, waitKey: string) {
    super(`Conflicting resume value for run "${runId}" and wait key "${waitKey}"`);
    this.name = "WaitConflictError";
  }
}

/** Public API contract for submit resume value outcome. */
export interface SubmitResumeValueOutcome {
  accepted: true;
  duplicate?: true;
}

type SubmittedValue<T> = {
  value: T;
  key: string;
};

type WaitingState<T> = {
  subscribers: number;
  promise: Promise<T>;
  resolve: (value: SubmittedValue<T>) => void;
  reject: (reason?: unknown) => void;
};

type RunSession<T> = {
  runId: string;
  /** The durable run's latest event id the control plane dispatched this start from. */
  startedFromEventId?: number;
  status: RunSessionStatus;
  abortController: AbortController;
  waitingStates: Map<string, WaitingState<T>>;
  preparedWaitKeys: Set<string>;
  submittedValues: Map<string, SubmittedValue<T>>;
  waitingTimeoutIds: Map<string, ReturnType<typeof setTimeout>>;
  sessionTimeoutId: ReturnType<typeof setTimeout> | null;
  /** Waits that keep the session open past its idle timeout, such as a pending approval. */
  holds: number;
};

type CancellationTombstone = {
  expiresAt: number;
  /** Set for a park cancellation: only starts from before this event are refused. */
  refusesStartsBeforeEventId?: number;
};

const DEFAULT_WAITING_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CANCELLATION_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_CANCELLATION_TOMBSTONES = 1_000;
const DEFAULT_MAX_CONCURRENT_SESSIONS = 100;
const MAX_SETTLING_CANCELLED_EXECUTIONS = 1_000;

/** Options accepted by run resume session manager. */
export interface RunResumeSessionManagerOptions<T> {
  waitingTtlMs?: number;
  sessionTtlMs?: number | null;
  /** How long an explicit cancellation can reject a delayed start for the same run. */
  cancellationTtlMs?: number;
  /** Maximum delayed-start cancellations retained by one manager instance. */
  maxCancellationTombstones?: number;
  maxConcurrentSessions?: number;
  /** Bound independent keyed waits per run; default one, maximum 32. */
  maxPendingWaitsPerRun?: number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  getConflictKey?: (value: T) => string;
}

function defaultConflictKey(value: unknown): string {
  return privateJsonStringify(value);
}

/** Implement run resume session manager. */
export class RunResumeSessionManager<T> {
  private readonly sessions = new Map<string, RunSession<T>>();
  private readonly cancellationTombstones = new Map<string, CancellationTombstone>();
  /**
   * Signal of a cancelled session per run id whose execution has not reported
   * settling yet. A start that reuses the run id supersedes it.
   */
  private readonly settlingCancelledSignals = new Map<string, AbortSignal>();
  /** Dispatch event id of the latest start per run id, kept after the session ends. */
  private readonly latestStartEventIds = new Map<string, number>();
  /** Signals of executions whose run id a later start has taken over. */
  private readonly supersededSignals = new WeakSet<AbortSignal>();

  private readonly maxPendingWaitsPerRun: number;
  constructor(
    private readonly options: RunResumeSessionManagerOptions<T> = {},
  ) {
    const maximum = options.maxPendingWaitsPerRun ?? 1;
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 32) {
      throw new TypeError("Invalid pending wait limit");
    }
    this.maxPendingWaitsPerRun = maximum;
  }

  private get waitingTtlMs(): number {
    return this.options.waitingTtlMs ?? DEFAULT_WAITING_TTL_MS;
  }

  private get sessionTtlMs(): number | null {
    return this.options.sessionTtlMs ?? null;
  }

  private get cancellationTtlMs(): number {
    return Math.max(1, this.options.cancellationTtlMs ?? DEFAULT_CANCELLATION_TTL_MS);
  }

  private get maxCancellationTombstones(): number {
    return Math.max(
      1,
      this.options.maxCancellationTombstones ?? DEFAULT_MAX_CANCELLATION_TOMBSTONES,
    );
  }

  private get maxConcurrentSessions(): number {
    return this.options.maxConcurrentSessions ?? DEFAULT_MAX_CONCURRENT_SESSIONS;
  }

  private get setTimeoutFn(): typeof setTimeout {
    return this.options.setTimeoutFn ?? globalThis.setTimeout.bind(globalThis);
  }

  private get clearTimeoutFn(): typeof clearTimeout {
    return this.options.clearTimeoutFn ?? globalThis.clearTimeout.bind(globalThis);
  }

  private get nowMs(): number {
    return Date.now();
  }

  private getConflictKey(value: T): string {
    const createConflictKey = this.options.getConflictKey ?? defaultConflictKey;
    return createConflictKey(value);
  }

  /**
   * Remember a cancellation so a delayed start of the run is refused. With
   * `refusesStartsBeforeEventId`, only starts dispatched from before that event
   * are refused. A tombstone already remembered for the run never gets less
   * strict.
   */
  private rememberCancellation(runId: string, refusesStartsBeforeEventId?: number): void {
    const now = this.nowMs;
    for (const [candidateRunId, tombstone] of this.cancellationTombstones) {
      if (tombstone.expiresAt <= now) {
        this.cancellationTombstones.delete(candidateRunId);
      }
    }

    const existing = this.cancellationTombstones.get(runId);
    this.cancellationTombstones.delete(runId);

    while (this.cancellationTombstones.size >= this.maxCancellationTombstones) {
      const oldestRunId = this.cancellationTombstones.keys().next().value;
      if (oldestRunId === undefined) break;
      this.cancellationTombstones.delete(oldestRunId);
    }

    const cutoff = existing === undefined
      ? refusesStartsBeforeEventId
      : existing.refusesStartsBeforeEventId === undefined ||
          refusesStartsBeforeEventId === undefined
      ? undefined
      : Math.max(existing.refusesStartsBeforeEventId, refusesStartsBeforeEventId);
    this.cancellationTombstones.set(runId, {
      expiresAt: now + this.cancellationTtlMs,
      ...(cutoff !== undefined ? { refusesStartsBeforeEventId: cutoff } : {}),
    });
  }

  private refusesCancelledStart(runId: string, startedFromEventId: number | undefined): boolean {
    const tombstone = this.cancellationTombstones.get(runId);
    if (tombstone === undefined) return false;
    if (tombstone.expiresAt <= this.nowMs) {
      this.cancellationTombstones.delete(runId);
      return false;
    }
    if (tombstone.refusesStartsBeforeEventId === undefined) return true;
    return startedFromEventId === undefined ||
      startedFromEventId < tombstone.refusesStartsBeforeEventId;
  }

  private clearWaitingTimeout(session: RunSession<T>, waitKey?: string): void {
    if (waitKey !== undefined) {
      const handle = session.waitingTimeoutIds.get(waitKey);
      if (handle !== undefined) this.clearTimeoutFn(handle);
      session.waitingTimeoutIds.delete(waitKey);
      return;
    }
    for (const handle of session.waitingTimeoutIds.values()) this.clearTimeoutFn(handle);
    session.waitingTimeoutIds.clear();
  }

  private clearSessionTimeout(session: RunSession<T>): void {
    if (session.sessionTimeoutId === null) return;
    this.clearTimeoutFn(session.sessionTimeoutId);
    session.sessionTimeoutId = null;
  }

  private scheduleSessionTimeout(session: RunSession<T>): void {
    if (this.sessionTtlMs === null) return;
    this.clearSessionTimeout(session);
    session.sessionTimeoutId = this.setTimeoutFn(() => {
      this.cancelRun(session.runId, session.abortController.signal);
    }, this.sessionTtlMs);
  }

  private scheduleWaitingTimeout(session: RunSession<T>, waitKey: string): void {
    this.clearWaitingTimeout(session, waitKey);
    const waiting = session.waitingStates.get(waitKey);
    const handle = this.setTimeoutFn(() => {
      if (waiting !== undefined && session.waitingStates.get(waitKey) === waiting) {
        this.cancelRun(session.runId, session.abortController.signal);
      }
    }, this.waitingTtlMs);
    session.waitingTimeoutIds.set(waitKey, handle);
  }

  private touchSession(session: RunSession<T>): void {
    if (session.holds > 0) return;
    if (session.status === "running" || session.status === "waiting") {
      this.scheduleSessionTimeout(session);
    }
  }

  private finalizeSession(
    session: RunSession<T>,
    status: Exclude<RunSessionStatus, "running" | "waiting">,
  ): void {
    session.status = status;
    this.clearWaitingTimeout(session);
    this.clearSessionTimeout(session);
    for (const state of [...session.waitingStates.values()]) {
      state.reject(
        status === "cancelled" ? new RunCancelledError() : new RunNotActiveError(session.runId),
      );
    }
    session.waitingStates.clear();
    if (
      status === "cancelled" &&
      !this.rememberSettlingCancellation(session.runId, session.abortController.signal)
    ) {
      // Every tracked cancellation is still executing, so evicting one would
      // recreate the stale-callback race. Keep this cancelled session in the
      // bounded session map instead: its run id cannot be reused until its
      // execution settles and its matching finalizer removes it.
      return;
    }
    this.sessions.delete(session.runId);
  }

  /**
   * A cancelled execution can ignore its abort and keep running. Remember its
   * signal until it settles so a start that reuses the run id supersedes it.
   * Returns false when every bounded slot is held by a still-settling
   * execution. The caller then retains the cancelled session as backpressure
   * instead of evicting live correctness state.
   */
  private rememberSettlingCancellation(runId: string, signal: AbortSignal): boolean {
    this.settlingCancelledSignals.delete(runId);
    if (this.settlingCancelledSignals.size >= MAX_SETTLING_CANCELLED_EXECUTIONS) {
      return false;
    }
    this.settlingCancelledSignals.set(runId, signal);
    return true;
  }

  /** Forget a cancelled execution once it settles; a later start no longer races it. */
  private forgetSettledCancellation(runId: string, signal: AbortSignal | undefined): void {
    if (signal !== undefined && this.settlingCancelledSignals.get(runId) === signal) {
      this.settlingCancelledSignals.delete(runId);
    }
  }

  startRun(input: { runId: string; threadId: string; startedFromEventId?: number }): AbortSignal {
    if (this.refusesCancelledStart(input.runId, input.startedFromEventId)) {
      throw new RunCancelledError(`Run "${input.runId}" was cancelled before start`);
    }

    const existing = this.sessions.get(input.runId);
    if (existing) {
      throw new RunAlreadyExistsError(input.runId);
    }

    if (this.sessions.size >= this.maxConcurrentSessions) {
      throw AGENT_ERROR.create({
        detail: `Maximum concurrent sessions (${this.maxConcurrentSessions}) reached`,
      });
    }

    const session: RunSession<T> = {
      runId: input.runId,
      ...(input.startedFromEventId !== undefined
        ? { startedFromEventId: input.startedFromEventId }
        : {}),
      status: "running",
      abortController: new AbortController(),
      waitingStates: new Map(),
      preparedWaitKeys: new Set(),
      submittedValues: new Map(),
      waitingTimeoutIds: new Map(),
      sessionTimeoutId: null,
      holds: 0,
    };

    const settlingSignal = this.settlingCancelledSignals.get(input.runId);
    if (settlingSignal !== undefined) {
      this.supersededSignals.add(settlingSignal);
      this.settlingCancelledSignals.delete(input.runId);
    }

    this.sessions.set(input.runId, session);
    this.rememberLatestStart(input.runId, input.startedFromEventId);
    this.touchSession(session);
    return session.abortController.signal;
  }

  /**
   * Keep the dispatch event of the latest start per run id after its session
   * ends. Execution receipts outlive the session and are keyed by run id alone,
   * so a fenced cancel needs this to tell whose execution they describe.
   */
  private rememberLatestStart(runId: string, startedFromEventId: number | undefined): void {
    this.latestStartEventIds.delete(runId);
    if (startedFromEventId === undefined) return;
    while (this.latestStartEventIds.size >= this.maxCancellationTombstones) {
      const oldestRunId = this.latestStartEventIds.keys().next().value;
      if (oldestRunId === undefined) break;
      this.latestStartEventIds.delete(oldestRunId);
    }
    this.latestStartEventIds.set(runId, startedFromEventId);
  }

  prepareForSignal(runId: string, waitKey: string): void {
    const session = this.sessions.get(runId);
    if (!session) {
      throw new RunNotActiveError(runId);
    }

    if (
      session.status === "completed" || session.status === "failed" ||
      session.status === "cancelled"
    ) {
      throw new RunNotActiveError(runId);
    }

    session.preparedWaitKeys.add(waitKey);
    this.touchSession(session);
  }

  async waitForSignal(runId: string, waitKey: string, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const session = this.sessions.get(runId);
    if (!session || session.status === "completed" || session.status === "failed") {
      throw new RunNotActiveError(runId);
    }
    if (session.abortController.signal.aborted || session.status === "cancelled") {
      throw new RunCancelledError();
    }
    session.preparedWaitKeys.add(waitKey);
    const existingValue = session.submittedValues.get(waitKey);
    if (existingValue) {
      session.status = session.waitingStates.size ? "waiting" : "running";
      this.touchSession(session);
      return existingValue.value;
    }
    const existingWait = session.waitingStates.get(waitKey);
    if (existingWait) return await this.subscribeToWait(session, waitKey, existingWait, signal);
    if (session.waitingStates.size >= this.maxPendingWaitsPerRun) {
      throw new WaitNotPendingError(runId, waitKey);
    }
    const result = Promise.withResolvers<T>();
    const remove = () => {
      this.clearWaitingTimeout(session, waitKey);
      session.waitingStates.delete(waitKey);
      if (session.status === "running" || session.status === "waiting") {
        session.status = session.waitingStates.size ? "waiting" : "running";
      }
    };
    const waiting: WaitingState<T> = {
      subscribers: 0,
      promise: result.promise,
      resolve: (value) => {
        remove();
        try {
          this.touchSession(session);
        } catch (error) {
          result.reject(error);
          this.cancelRun(session.runId, session.abortController.signal);
          throw error;
        }
        result.resolve(value.value);
      },
      reject: (reason) => {
        remove();
        result.reject(reason);
      },
    };
    session.waitingStates.set(waitKey, waiting);
    session.status = "waiting";
    try {
      this.scheduleWaitingTimeout(session, waitKey);
      this.touchSession(session);
    } catch (error) {
      session.waitingStates.get(waitKey)?.reject(error);
      this.cancelRun(session.runId, session.abortController.signal);
    }
    return await this.subscribeToWait(session, waitKey, waiting, signal);
  }

  private subscribeToWait(
    session: RunSession<T>,
    waitKey: string,
    waiting: WaitingState<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    waiting.subscribers++;
    const result = Promise.withResolvers<T>();
    let active = true;
    const finish = (settle: () => void) => {
      if (!active) return;
      active = false;
      signal?.removeEventListener("abort", abort);
      waiting.subscribers--;
      settle();
    };
    const abort = () => {
      const reason = signal?.reason ?? new RunCancelledError();
      finish(() => result.reject(reason));
      if (waiting.subscribers === 0 && session.waitingStates.get(waitKey) === waiting) {
        session.preparedWaitKeys.delete(waitKey);
        waiting.reject(reason);
      }
    };
    void waiting.promise.then(
      (value) => finish(() => result.resolve(value)),
      (error) => finish(() => result.reject(error)),
    );
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    return result.promise;
  }

  submitSignal(
    runId: string,
    input: { waitKey: string; value: T },
  ): SubmitResumeValueOutcome {
    const session = this.sessions.get(runId);
    if (!session) {
      throw new RunNotActiveError(runId);
    }

    const normalized: SubmittedValue<T> = {
      value: input.value,
      key: this.getConflictKey(input.value),
    };

    const existingValue = session.submittedValues.get(input.waitKey);
    if (existingValue) {
      if (existingValue.key === normalized.key) {
        return { accepted: true, duplicate: true };
      }

      throw new WaitConflictError(runId, input.waitKey);
    }

    if (
      session.status === "completed" || session.status === "failed" ||
      session.status === "cancelled"
    ) {
      throw new RunNotActiveError(runId);
    }

    const waiting = session.waitingStates.get(input.waitKey);
    if (!waiting) {
      if (
        !session.preparedWaitKeys.has(input.waitKey) ||
        (this.maxPendingWaitsPerRun === 1 && session.waitingStates.size !== 0)
      ) {
        throw new WaitNotPendingError(runId, input.waitKey);
      }
      session.submittedValues.set(input.waitKey, normalized);
      this.touchSession(session);
      return { accepted: true };
    }
    session.submittedValues.set(input.waitKey, normalized);
    waiting.resolve(normalized);
    return { accepted: true };
  }

  /**
   * Cancel a run this process already owns.
   *
   * In-process callers reach this with a run id they are already executing (a
   * session or waiting timeout, stream teardown, `reset`). It deliberately
   * cannot create a delayed-start cancellation tombstone: a tombstone rejects a
   * start that has not happened yet, so an unknown run id must never reach it
   * without verified authority. Remote control goes through
   * `cancelRunWithAuthority`.
   * Pass the signal returned by `startRun` when canceling one owned execution;
   * a later session that reuses the run id must remain unaffected.
   */
  cancelRun(runId: string, signal?: AbortSignal): boolean {
    if (signal && !this.getOwnedSession(runId, signal)) return false;
    return this.cancelRunById(runId, {});
  }

  /**
   * Cancel a run, and remember the cancellation for a delayed start, on behalf
   * of a remote caller whose authority over this exact run was verified.
   *
   * The run id comes out of the authority rather than from a separate argument,
   * so a caller holding authority for one run cannot direct the effect at
   * another. This is the only path to the tombstone.
   */
  cancelRunWithAuthority(
    authority: VerifiedRunControlAuthority,
    options: {
      /**
       * Remember the cancellation so any delayed start is refused (default).
       * `false` for an integration-auth park, whose resume must be able to start
       * the same run again: with `onlyIfStartedBeforeEventId` only delayed starts
       * of the parked generation are refused, and without it nothing is
       * remembered.
       */
      rememberCancellation?: boolean;
      /**
       * Cancel only a session dispatched from before this durable event id, and
       * refuse only delayed starts dispatched from before it. A caller names the
       * event its generation ended at, so a late or retried cancel cannot stop or
       * refuse a newer start that reused the run id.
       */
      onlyIfStartedBeforeEventId?: number;
      /**
       * Whether a fenced cancel stops a session that carries no dispatch event
       * id (default, as a park does). `false` leaves it running: its generation
       * is unknown, so it may be a newer start the caller does not address.
       */
      cancelUnknownGeneration?: boolean;
    } = {},
  ): boolean {
    const runId = assertRunControlAuthority(authority, "cancel");
    return this.cancelRunById(runId, {
      remember: options.onlyIfStartedBeforeEventId !== undefined
        ? { refusesStartsBeforeEventId: options.onlyIfStartedBeforeEventId }
        : options.rememberCancellation !== false
        ? {}
        : undefined,
      onlyIfStartedBeforeEventId: options.onlyIfStartedBeforeEventId,
      cancelUnknownGeneration: options.cancelUnknownGeneration !== false,
    });
  }

  /**
   * Whether the latest start of this run id is known to have been dispatched
   * from before this durable event id, including a start whose session has
   * already ended. A fenced cancel uses it to decide whether the execution
   * receipts kept for the run id describe the generation it addressed. `false`
   * when the latest start is newer, carried no event id, or is no longer
   * remembered: the receipts then cannot be attributed to the caller.
   */
  wasLatestStartBefore(runId: string, eventId: number): boolean {
    const startedFromEventId = this.latestStartEventIds.get(runId);
    return startedFromEventId !== undefined && startedFromEventId < eventId;
  }

  /**
   * Deliver a resume signal on behalf of a remote caller whose authority over
   * this exact run was verified. The run id comes out of the authority.
   */
  submitSignalWithAuthority(
    authority: VerifiedRunControlAuthority,
    input: { waitKey: string; value: T },
  ): SubmitResumeValueOutcome {
    const runId = assertRunControlAuthority(authority, "resume");
    return this.submitSignal(runId, input);
  }

  private cancelRunById(
    runId: string,
    options: {
      remember?: { refusesStartsBeforeEventId?: number };
      onlyIfStartedBeforeEventId?: number;
      cancelUnknownGeneration?: boolean;
    },
  ): boolean {
    // Remembered whether or not a session is found: the start this refuses may
    // still be on its way, and may arrive after a newer generation has finished.
    if (options.remember) {
      this.rememberCancellation(runId, options.remember.refusesStartsBeforeEventId);
    }

    const session = this.sessions.get(runId);
    if (
      session && options.onlyIfStartedBeforeEventId !== undefined &&
      session.startedFromEventId !== undefined &&
      session.startedFromEventId >= options.onlyIfStartedBeforeEventId
    ) {
      return false;
    }
    if (
      session && options.onlyIfStartedBeforeEventId !== undefined &&
      session.startedFromEventId === undefined && options.cancelUnknownGeneration === false
    ) {
      return false;
    }
    if (!session) {
      return false;
    }

    if (
      session.status === "completed" || session.status === "failed" ||
      session.status === "cancelled"
    ) {
      return false;
    }

    const waitingStates = [...session.waitingStates.values()];
    session.status = "cancelled";
    // Abort with an AbortError-shaped DOMException so provider SDK fetch
    // consumers treat it as cancellation and don't surface unhandled
    // rejections. The waiting-state reject path keeps RunCancelledError
    // so callers can still `instanceof` it.
    session.abortController.abort(new DOMException("Run cancelled", "AbortError"));
    for (const state of waitingStates) state.reject(new RunCancelledError());
    this.finalizeSession(session, "cancelled");
    return true;
  }

  /** Retire cancelled producer bookkeeping without changing its terminal outcome. */
  settleCancelledRun(runId: string, signal: AbortSignal): void {
    if (!signal.aborted) return;
    this.forgetSettledCancellation(runId, signal);
    const session = this.getOwnedSession(runId, signal);
    // Full cancellation tracking retains overflow in the session map instead.
    // Cleanup retires that exact cancelled producer without rewriting its outcome.
    if (session?.status === "cancelled") this.sessions.delete(runId);
  }

  /**
   * Finalize a run as completed. Pass the signal `startRun` returned so a stale
   * execution cannot finalize a newer session started under the same run id,
   * such as the resume of a run whose parked turn settled late.
   */
  completeRun(runId: string, signal?: AbortSignal): void {
    this.forgetSettledCancellation(runId, signal);
    const session = this.getOwnedSession(runId, signal);
    if (!session) return;
    this.finalizeSession(session, "completed");
  }

  /** Finalize a run as failed; see {@link completeRun} for `signal`. */
  failRun(runId: string, signal?: AbortSignal): void {
    this.forgetSettledCancellation(runId, signal);
    const session = this.getOwnedSession(runId, signal);
    if (!session) return;
    this.finalizeSession(session, "failed");
  }

  /**
   * Whether a newer session now owns the run id of the execution holding
   * `signal`. A run whose own session simply ended is not superseded; one whose
   * id was reused by a later start, such as the resume of a parked run, is,
   * even after that later session has finished and left the manager.
   */
  isSupersededRun(runId: string, signal: AbortSignal): boolean {
    if (this.supersededSignals.has(signal)) return true;
    const session = this.sessions.get(runId);
    return session !== undefined && session.abortController.signal !== signal;
  }

  private getOwnedSession(runId: string, signal?: AbortSignal): RunSession<T> | undefined {
    const session = this.sessions.get(runId);
    if (!session) return undefined;
    if (signal && session.abortController.signal !== signal) return undefined;
    return session;
  }

  getRunStatus(runId: string): RunSessionStatus | null {
    return this.sessions.get(runId)?.status ?? null;
  }

  /**
   * Keep an active run's session open past its idle timeout while it waits on something with its own deadline,
   * such as an approval that expires later. Releasing the last hold re-arms the timeout from that moment. A run
   * that is not active is not held.
   */
  holdRun(runId: string): () => void {
    const session = this.sessions.get(runId);
    if (!session || (session.status !== "running" && session.status !== "waiting")) return () => {};
    session.holds += 1;
    this.clearSessionTimeout(session);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      session.holds -= 1;
      if (this.sessions.get(runId) === session) this.touchSession(session);
    };
  }

  reset(): void {
    for (const runId of [...this.sessions.keys()]) {
      this.cancelRun(runId);
    }
    this.sessions.clear();
    this.cancellationTombstones.clear();
    this.latestStartEventIds.clear();
    this.settlingCancelledSignals.clear();
  }
}
