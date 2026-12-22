/** Request-scoped console transport for isolated API routes. */
import { createPrivateAsyncLocalStorage } from "../private-async-context.ts";
import { formatRouteConsoleMessage } from "#veryfront/routing/api/route-console.ts";
import { isFrameworkConsoleWrite } from "#veryfront/utils/logger/logger.ts";

export const WORKER_CONSOLE_LIMIT = 100;
export const WORKER_CONSOLE_WINDOW_MS = 60_000;
// The formatter can append a truncation marker after its character budget.
export const WORKER_CONSOLE_MESSAGE_LIMIT = 8256;
export type WorkerConsoleLevel = "debug" | "info" | "warn" | "error";
export interface WorkerConsoleMessage {
  type: "route-console";
  id: string;
  level: WorkerConsoleLevel;
  message: string;
}

const scope = createPrivateAsyncLocalStorage<{ id: string; active: boolean }>();
const apply = Reflect.apply;
const now = Date.now;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapDelete = Map.prototype.delete;
const mapEntries = Map.prototype.entries;
const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
const iteratorNext = Object.getPrototypeOf(new Map().entries()).next;
const levels = { log: "info", info: "info", warn: "warn", error: "error", debug: "debug" } as const;

/** A bounded project budget shared by every concurrent request and worker generation. */
export class WorkerConsoleBudget {
  private readonly projects = new Map<string, { start: number; count: number }>();

  take(project: string, time = now()): boolean {
    let budget = apply(mapGet, this.projects, [project]);
    if (!budget || time - budget.start >= WORKER_CONSOLE_WINDOW_MS) {
      if (!budget && apply(mapSize, this.projects, []) >= 10_000) {
        const entries = apply(mapEntries, this.projects, []);
        for (
          let entry = apply(iteratorNext, entries, []);
          !entry.done;
          entry = apply(iteratorNext, entries, [])
        ) {
          const [key, value] = entry.value;
          if (time - value.start >= WORKER_CONSOLE_WINDOW_MS) {
            apply(mapDelete, this.projects, [key]);
          }
        }
        if (apply(mapSize, this.projects, []) >= 10_000) return false;
      }
      budget = { start: time, count: 0 };
      apply(mapSet, this.projects, [project, budget]);
    }
    if (budget.count >= WORKER_CONSOLE_LIMIT) return false;
    budget.count++;
    return true;
  }
}

/** Install before project modules load, including modules retaining console references. */
export function installWorkerConsole(send: (message: WorkerConsoleMessage) => void): void {
  // One project owns this realm, so its worker-side budget needs only one key.
  const budget = new WorkerConsoleBudget();
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[method];
    console[method] = function (...args: unknown[]): void {
      const request = scope.getStore();
      if (!request || isFrameworkConsoleWrite()) return apply(original, console, args);
      if (!request.active) return;
      // Reject before formatting or posting, so floods do not amplify host work.
      if (!budget.take("project")) return;
      try {
        send({
          type: "route-console",
          id: request.id,
          level: levels[method],
          message: formatRouteConsoleMessage(args),
        });
      } catch {
        // Logging must not fail the route or leak raw unredacted arguments.
      }
    };
  }
}

export function runWithWorkerConsole<T>(id: string, fn: () => T | Promise<T>): Promise<T> {
  const request = { id, active: true };
  return scope.run(request, async () => {
    try {
      return await fn();
    } finally {
      // Detached callbacks cannot log into a later request that reuses the id.
      request.active = false;
    }
  });
}
