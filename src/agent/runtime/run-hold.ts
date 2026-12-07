/**
 * Keep a run's session alive while it waits on something with its own deadline, such as a person's approval.
 *
 * The run session manager registers itself as the provider; code that waits holds the run for the wait and
 * releases it when the wait settles. Without a provider, or for a run it does not know, holding does nothing.
 *
 * The provider lives on the global object, like the session manager itself, so every evaluated copy of the
 * framework holds runs through the one manager that owns their sessions.
 */
type RunHoldProvider = (runId: string) => () => void;

const RUN_HOLD_PROVIDER_GLOBAL_KEY = "__veryfrontAgentRunHoldProvider" as const;

type RunHoldGlobal = typeof globalThis & {
  [RUN_HOLD_PROVIDER_GLOBAL_KEY]?: RunHoldProvider;
};

/** Install (or remove) the session manager that honours holds. */
export function setRunHoldProvider(next: RunHoldProvider | undefined): void {
  const runtimeGlobal = globalThis as RunHoldGlobal;
  if (next) runtimeGlobal[RUN_HOLD_PROVIDER_GLOBAL_KEY] = next;
  else delete runtimeGlobal[RUN_HOLD_PROVIDER_GLOBAL_KEY];
}

/** Hold the run's session open; call the returned function once to release it. */
export function holdRun(runId: string): () => void {
  return (globalThis as RunHoldGlobal)[RUN_HOLD_PROVIDER_GLOBAL_KEY]?.(runId) ?? (() => {});
}
