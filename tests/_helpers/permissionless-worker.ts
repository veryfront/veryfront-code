import { MessageChannel } from "node:worker_threads";

export async function runPermissionlessWorker(
  source: string,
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
  const worker = new Worker(workerUrl, workerOptions);

  const { port1, port2 } = new MessageChannel();
  const closed = new Promise<void>((resolve) => port1.once("close", resolve));
  port1.start();
  port1.ref();

  try {
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Permissionless evaluator Worker timed out"));
      }, 5_000);
      worker.onmessage = (event: MessageEvent<unknown>) => {
        clearTimeout(timeout);
        resolve(event.data);
      };
      worker.onerror = (event: ErrorEvent) => {
        event.preventDefault();
        clearTimeout(timeout);
        reject(
          new Error(`Permissionless evaluator Worker failed: ${event.message}`),
        );
      };
      worker.postMessage(null, [port2]);
    });
  } finally {
    worker.terminate();
    port2.close();
    // The transferred port stays in the worker resource table through native
    // coverage collection. Its close event acknowledges teardown, unlike terminate().
    await closed;
    port1.close();
    URL.revokeObjectURL(workerUrl);
  }
}
