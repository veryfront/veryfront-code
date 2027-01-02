import { MessageChannel } from "node:worker_threads";

type WorkerOutcome = { value: unknown } | { error: Error };

export async function runPermissionlessWorker(
  source: string,
  kind = "evaluator",
  options: { separateCoverageDeadline?: boolean } = {},
): Promise<unknown> {
  const workerUrl = URL.createObjectURL(
    new Blob([`
      globalThis.__workerLifetime = await new Promise((resolve) => {
        globalThis.onmessage = (event) => resolve(event.ports[0]);
      });
      globalThis.onmessage = null;
      ${source}
    `], { type: "text/javascript" }),
  );
  const workerOptions: WorkerOptions & {
    deno: { permissions: "none" };
  } = {
    type: "module",
    deno: { permissions: "none" },
  };
  const { port1, port2 } = new MessageChannel();
  const closed = Promise.withResolvers<boolean>();
  const name = `Permissionless ${kind} Worker`;
  const timeoutMs = 5_000;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    port1.once("close", () => closed.resolve(true));
    port1.start();
    port1.ref();

    const worker = new Worker(workerUrl, workerOptions);
    let outcome: WorkerOutcome;
    try {
      outcome = await new Promise<WorkerOutcome>((resolve) => {
        worker.onerror = (event: ErrorEvent) => {
          event.preventDefault();
          resolve({ error: new Error(`${name} failed: ${event.message}`) });
        };
        worker.onmessage = (event: MessageEvent<unknown>) => resolve({ value: event.data });

        // A worker that never yields can prevent the transferred port
        // from signaling its native teardown.
        timeout = setTimeout(() => {
          resolve({ error: new Error(`${name} timed out`) });
          closed.resolve(false);
        }, timeoutMs);
        worker.postMessage(null, [port2]);
      });
    } finally {
      worker.terminate();
    }
    // The port stays in the worker resource table through native coverage
    // collection. terminate() alone only requests shutdown.
    if (options.separateCoverageDeadline && "value" in outcome) {
      // Only a successful reply starts a separate native profile flush phase.
      clearTimeout(timeout);
      timeout = setTimeout(() => closed.resolve(false), timeoutMs);
    }
    const didClose = await closed.promise;
    if ("error" in outcome) throw outcome.error;
    if (!didClose) throw new Error(`${name} teardown timed out`);
    return outcome.value;
  } finally {
    clearTimeout(timeout);
    port2.close();
    port1.close();
    URL.revokeObjectURL(workerUrl);
  }
}
