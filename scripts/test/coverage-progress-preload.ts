// Deno's parallel reporter can print results from a file before its worker
// finishes, or print nothing if the worker hangs during module evaluation.
// Track each worker from preload to unload independently of reporter output.
const progressDir = Deno.env.get("VERYFRONT_COVERAGE_PROGRESS_DIR");
if (progressDir) {
  trackAnalysisWorkers(progressDir);
  const testModule = Deno.mainModule;
  recordProgress(progressDir, testModule, "started");
  // Limit promise tracing to its isolate, including the framework preload.
  if (testModule.endsWith("/chat-composer.shared-context.test.tsx")) {
    watchComposer(testModule, progressDir);
  }
  addEventListener(
    "unload",
    () => recordProgress(progressDir, testModule, "unloaded"),
  );
}

function recordProgress(
  dir: string,
  file: string,
  phase: "started" | "unloaded",
) {
  try {
    const marker = Deno.makeTempFileSync({ dir, suffix: `.${phase}` });
    Deno.writeTextFileSync(marker, file);
  } catch {
    console.warn(
      `Coverage shard: unable to record worker progress (${phase}).`,
    );
  }
}

// A small route build leaves its analysis worker idle in the shared pool.
// Deno tears that worker down after the test isolate, racing process exit.
// Instrument only the framework analysis entry, only in coverage shards.
function trackAnalysisWorkers(dir: string) {
  const entry = new URL(
    "../../src/routing/api/module-loader/source-analysis-worker-entry.ts",
    import.meta.url,
  );
  const workers = new Set<Worker>();
  let lock: string | undefined;
  globalThis.Worker = class extends Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
      if (!(url instanceof URL) || url.href !== entry.href) {
        super(url, options);
        return;
      }
      lock ??= Deno.makeTempFileSync({ dir });
      const wrapped = new URL("./coverage-analysis-worker.ts", import.meta.url);
      wrapped.searchParams.set("lock", lock);
      super(wrapped, options);
      workers.add(this);
    }

    override terminate() {
      workers.delete(this);
      super.terminate();
    }
  };

  addEventListener("unload", () => {
    if (!lock) return;
    for (const worker of workers) worker.terminate();
    // terminate() requests shutdown. The native threads release their shared
    // locks only after flushing coverage, including workers retired mid-test.
    using lifetime = Deno.openSync(lock, { read: true, write: true });
    lifetime.lockSync(true);
  });
}

function watchComposer(file: string, dir: string): void {
  const timeoutMs = Number(Deno.env.get("VERYFRONT_COVERAGE_TIMEOUT_MS"));
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
  const deadline = Date.now() + timeoutMs;
  let nextCheckpoint = 0;
  function checkpoint(origin: Error) {
    // The parent can still read this sample if JS stops servicing timers.
    // Never propagate diagnostic I/O errors through a V8 hook.
    nextCheckpoint = Date.now() + 1_000;
    try {
      Deno.writeTextFileSync(
        `${dir}/composer.watch`,
        `${deadline}\n${file}\n${origin.stack}`,
      );
    } catch {
      console.warn("Coverage shard: unable to record composer checkpoint.");
    }
  }
  checkpoint(new Error("Framework preload"));
  addEventListener("load", () => {
    checkpoint(new Error("Module loaded"));
    nextCheckpoint = 0;
  }, { once: true });

  const pending = new Map<Promise<unknown>, Error>();
  // The timer's own stack cannot identify a suspended await. Deno 2.9.7
  // exposes V8's promise hooks through its internal core, not node:v8.
  type Hook = (promise: Promise<unknown>) => void;
  const runtime = Deno as unknown as {
    internal: symbol;
    [key: symbol]: {
      core: {
        setPromiseHooks(
          init: Hook,
          before: undefined,
          after: undefined,
          resolve: Hook,
        ): void;
      };
    };
  };
  runtime[runtime.internal]?.core?.setPromiseHooks?.(
    (promise) => {
      if (pending.size >= 256) pending.delete(pending.keys().next().value!);
      const origin = new Error();
      pending.set(promise, origin);
      if (Date.now() >= nextCheckpoint) checkpoint(origin);
    },
    undefined,
    undefined,
    (promise) => pending.delete(promise),
  );
  const timer = setTimeout(() => {
    const stacks = new Set<string>();
    for (const error of [...pending.values()].reverse()) {
      const frames = error.stack?.split("\n").slice(2).join("\n");
      if (frames) stacks.add(frames);
      if (stacks.size === 8) break;
    }
    const timeout = new Error(
      `Coverage file timed out after ${timeoutMs}ms: ${file}\nPending promise stacks:\n${
        [...stacks].join("\n\n")
      }`,
    );
    checkpoint(timeout);
    throw timeout;
  }, timeoutMs);
  Deno.unrefTimer(timer);
  addEventListener("unload", () => clearTimeout(timer));
}
