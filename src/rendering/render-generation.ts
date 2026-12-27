import { SERVICE_OVERLOADED } from "#veryfront/errors";
import { MAX_TIMER_DELAY_MS } from "#veryfront/utils/timer.ts";
import { completeOnResponseBodyConsumption } from "#veryfront/platform/compat/http/response-lifecycle.ts";

/** A renderer already bound to one immutable artifact generation. */
export interface RenderGenerationExecutor {
  /** Recheck this request's authority after any shared startup waits. */
  render(request: Request, assertAuthorized?: () => void): Promise<Response>;
  /**
   * Stop execution and settle only when no executor can access the artifacts.
   * Sending a termination signal or closing a listener alone is insufficient.
   * Reject if quiescence cannot be confirmed; repeated calls must be safe.
   */
  stop(): Promise<void>;
}

export interface RenderGenerationOptions {
  executor: RenderGenerationExecutor;
  /** Interrupt unfinished streams and the graceful drain when their executor exits. */
  executorExit?: AbortSignal;
  /** Release this owner's artifact references; retry safely after failure. */
  releaseArtifacts(): Promise<void>;
  /** Explicit admission budget. There is no hidden queue. */
  maxConcurrentRenders: number;
  /** Grace period before stopping unfinished execution. Zero stops immediately. */
  drainTimeoutMs: number;
}

/**
 * Own render admission, response draining, and artifact release as one lifetime.
 *
 * This is not a renderer, process launcher, or security sandbox. The executor
 * supplies rendering and confirmed shutdown; this owner never releases its
 * artifacts before that shutdown succeeds. A pool must separately account for
 * all admitted generations, including ones that are still closing.
 */
export class RenderGeneration {
  readonly #render: RenderGenerationExecutor["render"];
  readonly #stop: RenderGenerationExecutor["stop"];
  readonly #executorExit?: AbortSignal;
  readonly #releaseArtifacts: RenderGenerationOptions["releaseArtifacts"];
  readonly #maxConcurrentRenders: number;
  readonly #drainTimeoutMs: number;
  readonly #active = new Set<() => void>();
  #accepting = true;
  #drained?: () => void;
  #drainFinished = false;
  #executorStopped = false;
  #closing?: Promise<void>;

  constructor(options: RenderGenerationOptions) {
    const { maxConcurrentRenders, drainTimeoutMs } = options;
    if (!Number.isSafeInteger(maxConcurrentRenders) || maxConcurrentRenders < 1) {
      throw new RangeError("Render generation capacity must be a positive safe integer");
    }
    if (
      !Number.isInteger(drainTimeoutMs) || drainTimeoutMs < 0 ||
      drainTimeoutMs > MAX_TIMER_DELAY_MS
    ) {
      throw new RangeError("Render generation drain timeout is outside the supported range");
    }
    const { executor, releaseArtifacts } = options;
    this.#render = executor.render.bind(executor);
    this.#stop = executor.stop.bind(executor);
    this.#executorExit = options.executorExit;
    this.#releaseArtifacts = releaseArtifacts.bind(options);
    this.#maxConcurrentRenders = maxConcurrentRenders;
    this.#drainTimeoutMs = drainTimeoutMs;
  }

  /** Completion callback errors do not change rendering or admission settlement. */
  async render(
    request: Request,
    onComplete?: () => void,
    assertAuthorized?: () => void,
  ): Promise<Response> {
    request.signal.throwIfAborted();
    if (!this.#accepting) {
      throw SERVICE_OVERLOADED.create({ detail: "Render generation is draining" });
    }
    if (this.#active.size >= this.#maxConcurrentRenders) {
      throw SERVICE_OVERLOADED.create({ detail: "Render generation capacity is exhausted" });
    }
    const finish = () => {
      if (!this.#active.delete(finish)) return;
      if (this.#active.size === 0) this.#drained?.();
      try {
        onComplete?.();
      } catch {
        // A completion observer must not replace the render result or stream error.
      }
    };
    this.#active.add(finish);
    try {
      assertAuthorized?.();
      const response = await this.#render(request, assertAuthorized);
      return completeOnResponseBodyConsumption(
        response,
        finish,
        request.signal,
        { highWaterMark: 0 },
        { failureSignal: this.#executorExit },
      );
    } catch (error) {
      finish();
      throw error;
    }
  }

  /** Stop admission immediately, then drain, stop execution, and release artifacts. */
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#accepting = false;
    this.#closing = Promise.resolve().then(() => this.#close()).catch((error) => {
      this.#closing = undefined;
      throw error;
    });
    return this.#closing;
  }

  async #close(): Promise<void> {
    if (!this.#drainFinished) {
      // Cancellation may still be waiting on the dead executor. End the grace
      // period on exit, but keep reservations until stop confirms quiescence.
      if (this.#active.size > 0 && this.#drainTimeoutMs > 0 && !this.#executorExit?.aborted) {
        const drained = Promise.withResolvers<void>();
        const finishDrain = () => drained.resolve();
        this.#drained = finishDrain;
        const timer = setTimeout(finishDrain, this.#drainTimeoutMs);
        this.#executorExit?.addEventListener("abort", finishDrain, { once: true });
        try {
          await drained.promise;
        } finally {
          clearTimeout(timer);
          this.#executorExit?.removeEventListener("abort", finishDrain);
          this.#drained = undefined;
        }
      }
      this.#drainFinished = true;
    }
    if (!this.#executorStopped) {
      await this.#stop();
      this.#executorStopped = true;
      // Quiescence need not settle host response streams or pending headers.
      // Release their reservations only after stop succeeds, exactly once.
      for (const finish of this.#active) finish();
    }
    await this.#releaseArtifacts();
  }
}
