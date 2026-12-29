/** Stop executing when exact consumed-attempt ownership can no longer be observed. */

import { captureRequestContext } from "#veryfront/utils/logger/request-context.ts";
export function createProjectRunOwnershipMonitor(input: {
  initialExpiresAtMs: number;
  executionDeadlineAtMs: number;
  ownerSignal: AbortSignal;
  /** Read-only current attempt/source/actor check; never an admission or renewal endpoint. */
  observe(signal: AbortSignal): Promise<{ expiresAtMs: number }>;
}) {
  const deadline = input.executionDeadlineAtMs;
  if (
    !Number.isSafeInteger(deadline) || !Number.isSafeInteger(input.initialExpiresAtMs) ||
    deadline - Date.now() > 86_400_000 || Math.min(deadline, input.initialExpiresAtMs) <= Date.now()
  ) throw new TypeError("Invalid live execution ownership budget");
  const controller = new AbortController();
  const signal = AbortSignal.any([input.ownerSignal, controller.signal]);
  const observe = input.observe.bind(input);
  let expiry = Math.min(deadline, input.initialExpiresAtMs);
  let stopped = false, pending: Promise<void> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined,
    expires: ReturnType<typeof setTimeout> | undefined;
  const fail = () => {
    controller.abort(new Error("Project execution ownership unavailable"));
    stop();
  };
  const clear = () => {
    clearTimeout(refresh);
    clearTimeout(expires);
  };
  function stop() {
    stopped = true;
    clear();
    signal.removeEventListener("abort", stop);
  }
  const arm = () => {
    clear();
    if (stopped || signal.aborted) return;
    const remaining = expiry - Date.now();
    if (remaining <= 0) {
      fail();
      return;
    }
    expires = captureRequestContext()(setTimeout.bind(undefined, fail, remaining));
    refresh = captureRequestContext()(setTimeout.bind(undefined, () => {
      if (stopped || signal.aborted) return;
      pending = (async () => {
        try {
          const receipt = await observe(signal);
          if (stopped || signal.aborted) return;
          if (!Number.isSafeInteger(receipt.expiresAtMs) || receipt.expiresAtMs <= Date.now()) {
            fail();
            return;
          }
          expiry = Math.min(deadline, receipt.expiresAtMs);
          arm();
        } catch {
          fail();
        }
      })();
    }, Math.min(5000, Math.max(1, Math.floor(remaining / 2)))));
  };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  else arm();
  return {
    signal,
    /** Join original observation IO even if it ignored cancellation. */
    async close() {
      controller.abort(new Error("Project run ownership monitor closed"));
      stop();
      await pending;
    },
  };
}
