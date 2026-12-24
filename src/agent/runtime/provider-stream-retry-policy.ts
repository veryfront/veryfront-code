/**
 * Replays the runtime opens after a retryable provider stream failure that
 * produced no output beyond reasoning. A first-progress deadline can therefore
 * run once per attempt before the failure reaches the caller.
 */
export const MAX_RUNTIME_PROVIDER_STREAM_RETRIES = 1;

/** Provider stream attempts a single model call can make before it fails. */
export const RUNTIME_PROVIDER_STREAM_ATTEMPTS = MAX_RUNTIME_PROVIDER_STREAM_RETRIES + 1;

/**
 * Longest wait the runtime honors from a provider retry hint before it opens
 * the replay. A rate limit usually clears within a few seconds, and a longer
 * hint cannot be honored without approaching the outer chat stream watchdog.
 * The cap stays well inside the watchdog headroom the hosted budgets leave
 * (at least one second, and 15 seconds at the default 150 second watchdog),
 * so the hosted first-progress window does not count it.
 */
export const MAX_RUNTIME_PROVIDER_STREAM_RETRY_DELAY_MS = 5_000;

const NumberIsFinite = Number.isFinite;
const MathCeil = Math.ceil;
const MathMin = Math.min;

/**
 * Resolve how long to wait before replaying a failed provider stream. Only a
 * finite, non-negative provider hint delays the replay, capped at
 * {@link MAX_RUNTIME_PROVIDER_STREAM_RETRY_DELAY_MS}.
 */
export function resolveRuntimeProviderStreamRetryDelayMs(retryAfterMs: unknown): number {
  if (typeof retryAfterMs !== "number" || !NumberIsFinite(retryAfterMs) || retryAfterMs < 0) {
    return 0;
  }
  return MathMin(MathCeil(retryAfterMs), MAX_RUNTIME_PROVIDER_STREAM_RETRY_DELAY_MS);
}
