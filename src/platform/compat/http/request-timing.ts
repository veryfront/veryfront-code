/**
 * A deadline owns a fresh signal. Use it to associate transport milestones
 * without adding fields to credential-bearing RequestInit objects. A later
 * attempt gets its own timestamps, even if an earlier transport settles late.
 */
const now = performance.now.bind(performance);
const max = Math.max;
const round = Math.round;
const attempts = new WeakMap<AbortSignal, () => RequestAttempt>();
const register = attempts.set.bind(attempts);
const lookup = attempts.get.bind(attempts);

export interface RequestAttempt {
  dispatched(usesTunnel?: boolean): void;
  connecting(): void;
  connected(): void;
  headers(): void;
}

export function beginRequestAttempt(signal?: AbortSignal | null): RequestAttempt | undefined {
  return signal ? lookup(signal)?.() : undefined;
}

export function startRequestTiming(signal: AbortSignal, timeoutMs: number) {
  const started = now();
  let attempt = 0;
  let retryStarted: number | undefined;
  function newAttempt(start: number) {
    let dispatch: number | undefined;
    let tunnel = false;
    let dial: number | undefined;
    let connected: number | undefined;
    let headers: number | undefined;
    function phase() {
      if (headers !== undefined) return "body";
      if (connected !== undefined) return "headers";
      if (dial !== undefined) return "connect";
      if (dispatch === undefined) return "pre_dispatch";
      return tunnel ? "tunnel" : "headers";
    }
    return {
      dispatched(usesTunnel = false) {
        dispatch ??= now();
        tunnel = usesTunnel;
      },
      connecting() {
        dial = now();
      },
      connected() {
        connected = now();
      },
      headers() {
        headers = now();
      },
      snapshot(end: number) {
        // Dispatch is the handoff to native fetch. Deno's SOCKS tunnel dials
        // after that handoff. TLS and server processing precede headers.
        const waitingSince = tunnel ? connected : dispatch;
        return {
          phase: phase(),
          dispatchMs: dispatch === undefined ? undefined : round(dispatch - start),
          tunnelMs: tunnel && dispatch !== undefined ? round((dial ?? end) - dispatch) : undefined,
          connectMs: dial === undefined ? undefined : round((connected ?? end) - dial),
          headersMs: waitingSince === undefined
            ? undefined
            : round((headers ?? end) - waitingSince),
          bodyMs: headers === undefined ? undefined : round(end - headers),
        };
      },
    };
  }
  let current = newAttempt(started);
  register(signal, () => {
    if (attempt > 0) current = newAttempt(now());
    attempt++;
    retryStarted = undefined;
    return current;
  });
  return {
    retryWait() {
      retryStarted = now();
    },
    snapshot() {
      const end = now();
      const elapsedMs = round(end - started);
      const phases = current.snapshot(retryStarted ?? end);
      return {
        ...phases,
        phase: retryStarted === undefined ? phases.phase : "retry_wait",
        retryWaitMs: retryStarted === undefined ? undefined : round(end - retryStarted),
        attempt,
        elapsedMs,
        timeoutMs,
        // Timer lateness at the deadline, not a process-wide lag sample.
        deadlineLagMs: max(0, elapsedMs - timeoutMs),
      };
    },
  };
}
