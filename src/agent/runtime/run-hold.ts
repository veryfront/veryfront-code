/**
 * Keep a run's session alive while it waits on something with its own deadline, such as a person's approval.
 *
 * The run session manager registers itself as the provider; code that waits holds the run for the wait and
 * releases it when the wait settles. Without a provider, or for a run it does not know, holding does nothing.
 */
type RunHoldProvider = (runId: string) => () => void;

let provider: RunHoldProvider | undefined;

/** Install (or remove) the session manager that honours holds. */
export function setRunHoldProvider(next: RunHoldProvider | undefined): void {
  provider = next;
}

/** Hold the run's session open; call the returned function once to release it. */
export function holdRun(runId: string): () => void {
  return provider?.(runId) ?? (() => {});
}
