/**
 * Request-scoped console transport for a project's code in its own worker.
 * That code reads the project's environment, so its output goes only to the
 * request's log: at every level, from every console method, and also from
 * callbacks that run after the request.
 */
import { createPrivateAsyncLocalStorage } from "../private-async-context.ts";
import { formatRouteConsoleMessage } from "#veryfront/routing/api/route-console.ts";
import {
  isFrameworkConsoleWrite,
  isLogLevelEnabled,
  LogLevel,
} from "#veryfront/utils/logger/logger.ts";
import {
  getProjectNoticeLevel,
  installProjectNoticeSink,
  type ProjectNotice,
} from "#veryfront/utils/logger/project-notice.ts";

export const WORKER_CONSOLE_LIMIT = 100;
/** Lines at a level that the host doesn't log leave this much room for the others. */
export const WORKER_CONSOLE_UNLOGGED_LIMIT = WORKER_CONSOLE_LIMIT / 2;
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
  /** For the operator instead of the request's log. The host writes its text, not `message`. */
  notice?: ProjectNotice;
}

interface RequestConsole {
  readonly id: string;
  /** Levels that the host logs. Zero if it has no log for the request. */
  readonly levelMask: number;
}

const scope = createPrivateAsyncLocalStorage<RequestConsole>();
const apply = Reflect.apply;
const now = Date.now;
const clock = performance.now.bind(performance);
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
/** The level itself if the host logs it, or else the lowest one that it logs. */
export function getLoggedLevel(level: WorkerConsoleLevel): WorkerConsoleLevel {
  if (isWorkerConsoleLevelEnabled(level)) return level;
  if (isWorkerConsoleLevelEnabled("info")) return "info";
  return isWorkerConsoleLevelEnabled("warn") ? "warn" : "error";
}

/** A bounded project budget shared by every concurrent request and worker generation. */
export class WorkerConsoleBudget {
  private readonly projects = new Map<string, BudgetWindow>();

  take(project: string, time = now(), limit = WORKER_CONSOLE_LIMIT): boolean {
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
    if (budget.count >= limit) return false;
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

/** The budget of each project's lines in this process, whichever code printed them. */
export const projectConsoleBudget = new WorkerConsoleBudget();

type PrintedLine = { level: WorkerConsoleLevel; args: unknown[] };

const counts = new Map<string, number>();
const timers = new Map<string, number>();

function printTimer(label: unknown, data: unknown[]): PrintedLine | undefined {
  const start = apply(mapGet, timers, [`${label}`]) as number | undefined;
  if (start === undefined) return undefined;
  return { level: "info", args: [`${label}: ${clock() - start}ms`, ...data] };
}

/** What each console method prints, or undefined if a call prints nothing. */
const printers = {
  log: (...args: unknown[]) => ({ level: "info", args }),
  info: (...args: unknown[]) => ({ level: "info", args }),
  warn: (...args: unknown[]) => ({ level: "warn", args }),
  error: (...args: unknown[]) => ({ level: "error", args }),
  debug: (...args: unknown[]) => ({ level: "debug", args }),
  // The other arguments of these are display options.
  dir: (value: unknown) => ({ level: "info", args: [value] }),
  dirxml: (value: unknown) => ({ level: "info", args: [value] }),
  table: (value: unknown) => ({ level: "info", args: [value] }),
  group: (...args: unknown[]) => args.length ? { level: "info", args } : undefined,
  groupCollapsed: (...args: unknown[]) => args.length ? { level: "info", args } : undefined,
  trace: (...args: unknown[]) => ({ level: "info", args: ["Trace:", ...args] }),
  assert: (condition: unknown, ...args: unknown[]) =>
    condition ? undefined : { level: "error", args: ["Assertion failed:", ...args] },
  count: (label: unknown = "default") => {
    const count = ((apply(mapGet, counts, [`${label}`]) as number | undefined) ?? 0) + 1;
    apply(mapSet, counts, [`${label}`, count]);
    return { level: "info", args: [`${label}: ${count}`] };
  },
  countReset: (label: unknown = "default") => {
    apply(mapDelete, counts, [`${label}`]);
    return undefined;
  },
  time: (label: unknown = "default") => {
    apply(mapSet, timers, [`${label}`, clock()]);
    return undefined;
  },
  timeLog: (label: unknown = "default", ...data: unknown[]) => printTimer(label, data),
  timeEnd: (label: unknown = "default") => {
    const line = printTimer(label, []);
    apply(mapDelete, timers, [`${label}`]);
    return line;
  },
} satisfies Record<string, (...args: unknown[]) => PrintedLine | undefined>;

/** Install before project modules load, including modules retaining console references. */
export function installWorkerConsole(send: (message: WorkerConsoleMessage) => void): void {
  // One project owns this realm, so its worker-side budget needs only one key.
  const budget = new WorkerConsoleBudget();

  function forward(
    request: RequestConsole,
    { level, args }: PrintedLine,
    notice?: ProjectNotice,
  ): void {
    const id = request.id;
    const isLogged = (request.levelMask & levelBits[level]) !== 0;
    // Reject before formatting or posting, so floods do not amplify host work.
    const limit = isLogged ? WORKER_CONSOLE_LIMIT : WORKER_CONSOLE_UNLOGGED_LIMIT;
    if (budget.take("project", now(), limit)) {
      send({
        type: "route-console",
        id,
        level,
        message: formatRouteConsoleMessage(args),
        ...(notice ? { notice } : {}),
      });
      return;
    }
    if (!isLogged || !budget.warnOnce("project")) return;
    send({
      type: "route-console",
      id,
      level: "warn",
      message: WORKER_CONSOLE_LIMIT_MESSAGE,
      limited: true,
    });
  }

  installProjectNoticeSink((notice) => {
    const request = scope.getStore();
    if (!request?.levelMask) return false;
    forward(request, { level: getProjectNoticeLevel(notice.kind), args: [] }, notice);
    return true;
  });

  for (const method of Object.keys(printers) as (keyof typeof printers)[]) {
    const original = console[method] as (...args: unknown[]) => void;
    const print = printers[method] as (...args: unknown[]) => PrintedLine | undefined;
    console[method] = function (...args: unknown[]): void {
      const request = scope.getStore();
      if (!request?.levelMask || isFrameworkConsoleWrite()) return apply(original, console, args);
      try {
        const line = print(...args);
        if (line) forward(request, line);
      } catch {
        // Logging must not fail the route or leak raw unredacted arguments.
      }
    };
  }
}

/** Also prints for work that `fn` leaves behind, with the same `id`. */
export function runWithWorkerConsole<T>(
  id: string,
  fn: () => T | Promise<T>,
  levelMask = getWorkerConsoleLevelMask(),
): Promise<T> {
  return scope.run({ id, levelMask }, async () => await fn());
}
