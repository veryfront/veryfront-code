import type {
  ConnectionStatus,
  IntegrationClient,
  IntegrationConnectionWaitOptions,
  IntegrationConnectionWaitOutcome,
} from "./client-types.ts";

/** Upper bound for one wait; a longer consent needs a new handoff anyway. */
export const MAX_INTEGRATION_CONNECTION_WAIT_MS = 15 * 60 * 1000;
const INITIAL_POLL_DELAY_MS = 250;
const MAX_POLL_DELAY_MS = 2000;

/** UUIDs compare case-insensitively; the response validators accept either casing. */
function identity(status: ConnectionStatus): { id?: string; generation?: string } {
  // A baseline stored by a deployed project can use the ID names from before 0.1.1296.
  const legacy = status as { connection_id?: string; connection_generation_id?: string };
  return {
    id: (status.connectionId ?? legacy.connection_id)?.toLowerCase(),
    generation: (status.connectionGenerationId ?? legacy.connection_generation_id)?.toLowerCase(),
  };
}

/** Deployed projects read the ID names from before 0.1.1296, which the types no longer declare. */
function withLegacyIds(status: ConnectionStatus): ConnectionStatus {
  return Object.freeze({
    ...status,
    connection_id: status.connectionId,
    connection_generation_id: status.connectionGenerationId,
  });
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** @internal Implementation of `IntegrationClient.waitForConnection`. */
export async function waitForIntegrationConnection(
  client: Pick<IntegrationClient, "getConnectionStatus" | "listConnections">,
  integration: string,
  options: IntegrationConnectionWaitOptions,
): Promise<IntegrationConnectionWaitOutcome> {
  const { scope, before, timeoutMs, signal: callerSignal } = options;
  if (scope !== "user" && scope !== "project") {
    throw new TypeError("Connection wait requires an explicit user or project scope");
  }
  if (
    !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_INTEGRATION_CONNECTION_WAIT_MS
  ) {
    throw new RangeError(
      `timeoutMs must be an integer between 1 and ${MAX_INTEGRATION_CONNECTION_WAIT_MS}`,
    );
  }
  if (before && before.integration !== integration) {
    throw new TypeError("The baseline status must describe the same integration");
  }
  if (before && before.scope !== scope) {
    throw new TypeError("The baseline status must describe the same scope");
  }
  const baseline = before ? identity(before) : undefined;
  if (before?.connected && (!baseline?.id || !baseline.generation)) {
    throw new TypeError("A connected baseline must include its connection id and generation");
  }
  callerSignal?.throwIfAborted();
  // A disconnected baseline still names its row; the same id and generation is not new consent.
  const previous = baseline;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline.signal]) : deadline.signal;
  const timedOut = { status: "timed_out", integration, scope } as const;
  let pollDelay = INITIAL_POLL_DELAY_MS;
  try {
    while (true) {
      try {
        const status = await client.getConnectionStatus(integration, scope, { signal });
        const current = identity(status);
        const replaced = !previous?.id || !previous.generation ||
          current.id !== previous.id || current.generation !== previous.generation;
        if (status.connected && current.id && current.generation && replaced) {
          for await (
            const connection of client.listConnections(integration, { signal })
          ) {
            if (
              connection.id.toLowerCase() === current.id &&
              connection.connection_generation_id.toLowerCase() === current.generation &&
              connection.scope === scope && connection.status === "connected"
            ) {
              return {
                status: "connection_observed",
                integration,
                scope,
                connection,
                connection_status: withLegacyIds(status),
              };
            }
          }
        }
        await delay(pollDelay, signal);
      } catch (error) {
        if (callerSignal?.aborted) throw callerSignal.reason;
        if (deadline.signal.aborted) return timedOut;
        throw error;
      }
      pollDelay = Math.min(pollDelay * 2, MAX_POLL_DELAY_MS);
    }
  } finally {
    clearTimeout(timer);
  }
}
