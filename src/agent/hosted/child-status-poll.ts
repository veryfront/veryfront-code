import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";

/** Wait for the next child status poll, waking promptly on cancellation. */
export async function waitForHostedChildStatusPoll(
  ms: number,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (ms <= 0 || abortSignal?.aborted) {
    return;
  }

  await new Promise<void>((resolve) => {
    const timeoutId = runOutsideRequests(() =>
      setTimeout(() => {
        abortSignal?.removeEventListener("abort", resolveOnAbort);
        resolve();
      }, ms)
    );

    const resolveOnAbort = () => {
      clearTimeout(timeoutId);
      abortSignal?.removeEventListener("abort", resolveOnAbort);
      resolve();
    };

    abortSignal?.addEventListener("abort", resolveOnAbort, { once: true });
  });
}
