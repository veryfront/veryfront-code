export async function runPermissionlessWorker(
  source: string,
): Promise<unknown> {
  const workerUrl = URL.createObjectURL(
    new Blob([source], { type: "text/javascript" }),
  );
  const workerOptions: WorkerOptions & {
    deno: { permissions: "none" };
  } = {
    type: "module",
    deno: { permissions: "none" },
  };
  const worker = new Worker(workerUrl, workerOptions);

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
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(workerUrl);
  }
}
