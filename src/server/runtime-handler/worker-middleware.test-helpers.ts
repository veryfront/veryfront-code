import { runWorkerMiddleware } from "#veryfront/middleware/worker-middleware-work.ts";
import {
  abandonWorkerHostCalls,
  installWorkerHostCallSender,
  runWithWorkerHostCalls,
  settleWorkerHostCall,
} from "#veryfront/security/sandbox/worker-host-call.ts";
import type { RunProjectWork } from "../handlers/request/api/project-work-runner.ts";

/** Runs both sides in one process. Only JSON and host calls cross between them. */
export function connectWorkerMiddleware(
  middleware: unknown,
  crossed: string[] = [],
): RunProjectWork {
  return async (input, { hostServices, signal }) => {
    const id = crypto.randomUUID();
    installWorkerHostCallSender(({ callId, service, payload }) => {
      crossed.push(service);
      const settled = hostServices![service]!(structuredClone(payload), {
        signal: new AbortController().signal,
      });
      settled.then(
        (value) => settleWorkerHostCall(callId, true, structuredClone(value)),
        () => settleWorkerHostCall(callId, false, undefined),
      );
    });
    const stopped = Promise.withResolvers<never>();
    signal?.addEventListener("abort", () => stopped.reject(signal.reason), { once: true });
    try {
      const work = runWithWorkerHostCalls(id, () =>
        runWorkerMiddleware({
          module: { default: middleware },
          moduleId: "test",
          input: JSON.parse(JSON.stringify(input)),
          signal: signal ?? new AbortController().signal,
        }));
      return JSON.parse(JSON.stringify(await Promise.race([work, stopped.promise])));
    } finally {
      abandonWorkerHostCalls(id);
    }
  };
}
