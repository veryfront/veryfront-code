import { createCanonicalCapabilitiesHandler } from "#veryfront/agent/service/canonical-capabilities.ts";
import { createInstalledProjectRunDispatcher } from "./installed-project-run-dispatcher.ts";
import {
  createHostedExecutorSessionPool,
  type HostedExecutorSessionPoolOptions,
} from "#veryfront/agent/hosted/executor-session-pool.ts";
import {
  JSON_VALUE_MAX_SERIALIZED_BYTES,
  snapshotByteBoundedJsonValue,
} from "#veryfront/schemas/json-value.ts";
import { serializeProjectRunOutput } from "#veryfront/agent/hosted/project-run-output-stream.ts";

/** Own preparation and raw session retirement independently from HTTP response completion. */
export function createInstalledProjectRunBroker(
  options:
    & Omit<Parameters<typeof createInstalledProjectRunDispatcher>[0], "sessions" | "ownerSignal">
    & {
      pool: HostedExecutorSessionPoolOptions;
      metadata?: { publicKeyPem: string; audience: string; projectId: string };
    },
) {
  const owner = new AbortController();
  const pool = createHostedExecutorSessionPool({
    ...options.pool,
    signal: options.pool.signal
      ? AbortSignal.any([owner.signal, options.pool.signal])
      : owner.signal,
  });
  const dispatch = createInstalledProjectRunDispatcher({
    ...options,
    sessions: pool,
    ownerSignal: pool.signal,
  });
  const maximumPreparing = options.pool.maxActive;
  const pending = new Set<Promise<unknown>>();
  let stopped = false, closing: Promise<void> | undefined;
  const capabilities = options.metadata
    ? createCanonicalCapabilitiesHandler({
      ...options.metadata,
      expectedSurface: "studio",
      signal: pool.signal,
      accountAgentExecution: false,
      confirmProjectRunExecution: dispatch.confirmProjectRunExecution,
    })
    : undefined;
  return {
    ...(capabilities ? { capabilities } : {}),
    confirmProjectRunExecution: dispatch.confirmProjectRunExecution,
    get active() {
      return pool.active;
    },
    get preparing() {
      return pending.size;
    },
    async handle(...args: Parameters<typeof dispatch>): Promise<Response> {
      if (stopped || pool.signal.aborted) throw new Error("Project run broker stopped");
      if (pending.size >= maximumPreparing) {
        throw new Error("Project run broker preparation capacity exceeded");
      }
      const operation = Promise.resolve().then(() => dispatch(...args));
      pending.add(operation);
      try {
        const snapshot = snapshotByteBoundedJsonValue(
          await operation,
          JSON_VALUE_MAX_SERIALIZED_BYTES,
        );
        if (
          !snapshot.success || !snapshot.value || typeof snapshot.value !== "object" ||
          Array.isArray(snapshot.value)
        ) throw new TypeError("Invalid project run response");
        const result = snapshot.value;
        if (
          Object.keys(result).length !== 3 || !Object.hasOwn(result, "body") ||
          !Array.isArray(result.headers) ||
          !Number.isInteger(result.status) || Number(result.status) < 200 ||
          Number(result.status) > 599
        ) throw new TypeError("Invalid project run response");
        const headers = new Headers({
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        for (const pair of result.headers) {
          if (
            !Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" ||
            typeof pair[1] !== "string" ||
            ![
              "content-type",
              "x-veryfront-runtime-id",
              "x-veryfront-runtime-name",
              "x-veryfront-runtime-mode",
            ].includes(
              pair[0],
            )
          ) throw new TypeError("Invalid project run response header");
          if (pair[0] !== "content-type") headers.set(pair[0], pair[1]);
        }
        return new Response(serializeProjectRunOutput(result.body), {
          status: Number(result.status),
          headers,
        });
      } finally {
        pending.delete(operation);
      }
    },
    close(): Promise<void> {
      if (closing) return closing;
      stopped = true;
      owner.abort(new Error("Project run broker stopped"));
      closing = (async () => {
        const results = await Promise.allSettled([pool.shutdown(), ...pending]);
        const failures = results.slice(0, 1).flatMap((result) =>
          result.status === "rejected" ? [result.reason] : []
        );
        // Request failures are delivered to their own callers; failed raw retirement must surface here.
        try {
          await pool.settled;
        } catch (error) {
          failures.push(error);
        }
        if (failures.length) {
          throw new AggregateError(failures, "Project run broker retirement failed");
        }
      })();
      return closing;
    },
  };
}
