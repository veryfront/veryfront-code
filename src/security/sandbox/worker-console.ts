/**
 * Request-scoped console transport for isolated API routes.
 * Detached callbacks stop forwarding when the route settles: the host no longer
 * holds their request logger, and request IDs can be reused by later routes.
 */
import { createPrivateAsyncLocalStorage } from "../private-async-context.ts";
import { formatRouteConsoleMessage } from "#veryfront/routing/api/route-console.ts";
import {
  isFrameworkConsoleWrite,
  isLogLevelEnabled,
  LogLevel,
} from "#veryfront/utils/logger/logger.ts";

export const WORKER_CONSOLE_LIMIT = 100;
export const WORKER_CONSOLE_WINDOW_MS = 60_000;
// The formatter can append a truncation marker after its character budget.
export const WORKER_CONSOLE_MESSAGE_LIMIT = 8256;
export const WORKER_CONSOLE_LIMIT_MESSAGE =
  "Route console output limit reached. Further messages are dropped for this window.";
export type WorkerConsoleLevel = "debug" | "info" | "warn" | "error";
export interface WorkerConsoleMessage {
  type: "route-console";
  id: string;
  level: WorkerConsoleLevel;
  message: string;
  limited?: boolean;
}

const scope = createPrivateAsyncLocalStorage<{ id: string; active: boolean; levelMask: number }>();
const apply = Reflect.apply;
const now = Date.now;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapDelete = Map.prototype.delete;
const mapEntries = Map.prototype.entries;
const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
type BudgetWindow = { start: number; count: number; warned: boolean };
const iteratorNext = Object.getPrototypeOf(new Map().entries()).next as (
  this: MapIterator<[string, BudgetWindow]>,
) => IteratorResult<[string, BudgetWindow]>;
const levelBits = { debug: 1, info: 2, warn: 4, error: 8 } as const;

/** Snapshot the host configuration before dispatching project code. */
export function getWorkerConsoleLevelMask(): number {
  return (isLogLevelEnabled(LogLevel.DEBUG) ? 1 : 0) |
    (isLogLevelEnabled(LogLevel.INFO) ? 2 : 0) |
    (isLogLevelEnabled(LogLevel.WARN) ? 4 : 0) |
    (isLogLevelEnabled(LogLevel.ERROR) ? 8 : 0);
}

export function isWorkerConsoleLevelEnabled(level: WorkerConsoleLevel): boolean {
  return (getWorkerConsoleLevelMask() & levelBits[level]) !== 0;
}
const levels = { log: "info", info: "info", warn: "warn", error: "error", debug: "debug" } as const;

/** A bounded project budget shared by every concurrent request and worker generation. */
export class WorkerConsoleBudget {
  private readonly projects = new Map<string, BudgetWindow>();

  take(project: string, time = now()): boolean {
    let budget = apply(mapGet, this.projects, [project]);
    if (!budget || time - budget.start >= WORKER_CONSOLE_WINDOW_MS) {
      if (!budget && apply(mapSize, this.projects, []) >= 10_000) {
        const entries = apply(mapEntries, this.projects, []) as MapIterator<[string, BudgetWindow]>;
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
      budget = { start: time, count: 0, warned: false };
      apply(mapSet, this.projects, [project, budget]);
    }
    if (budget.count >= WORKER_CONSOLE_LIMIT) return false;
    budget.count++;
    return true;
  }
  /** One diagnostic outside the message budget per active project window. */
  warnOnce(project: string): boolean {
    const budget = apply(mapGet, this.projects, [project]) as BudgetWindow | undefined;
    if (!budget || budget.warned) return false;
    budget.warned = true;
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
      if (!(request.levelMask & levelBits[levels[method]])) return apply(original, console, args);
      // Reject before formatting or posting, so floods do not amplify host work.
      const accepted = budget.take("project");
      if (!accepted && !budget.warnOnce("project")) return;
      try {
        if (!accepted) {
          send({
            type: "route-console",
            id: request.id,
            level: "warn",
            message: WORKER_CONSOLE_LIMIT_MESSAGE,
            limited: true,
          });
          return;
        }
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

export function runWithWorkerConsole<T>(
  id: string,
  fn: () => T | Promise<T>,
  levelMask = getWorkerConsoleLevelMask(),
): Promise<T> {
  const request = { id, active: true, levelMask };
  return scope.run(request, async () => {
    try {
      return await fn();
    } finally {
      // Detached callbacks cannot log into a later request that reuses the id.
      request.active = false;
    }
  });
}
