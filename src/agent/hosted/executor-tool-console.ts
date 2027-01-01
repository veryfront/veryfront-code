import { runWithConsoleTransport } from "#veryfront/routing/api/route-console.ts";
import { defineSchema, type JsonValue } from "#veryfront/schemas/index.ts";
import {
  getLoggedLevel,
  isWorkerConsoleLevelEnabled,
  projectConsoleBudget,
  WORKER_CONSOLE_LIMIT_MESSAGE,
  WORKER_CONSOLE_MESSAGE_LIMIT,
  WORKER_CONSOLE_UNLOGGED_LIMIT,
  WorkerConsoleBudget,
} from "#veryfront/security/sandbox/worker-console.ts";
import { getBaseLogger } from "#veryfront/utils/logger/logger.ts";
import { sanitizeUrlCredentials } from "#veryfront/utils/logger/redact.ts";
import { executorToolJson } from "./executor-tool-schema.ts";

/** Only a host that opts in understands console frames on the tool stream. */
export const PROJECT_TOOL_CONSOLE = "project.tool-console";

const getConsoleFrame = defineSchema((v) =>
  v.object({
    type: v.literal("console"),
    level: v.enum(["info", "warn", "error", "debug"] as const),
    message: v.string().max(WORKER_CONSOLE_MESSAGE_LIMIT),
    limited: v.literal(true).optional(),
  }).strict()
);

/** Bound output before formatting and before it crosses the process boundary. */
export function createToolConsoleTransport() {
  const budget = new WorkerConsoleBudget();
  let enabled = false;
  return {
    enable() {
      enabled = true;
      return true;
    },
    run<T>(fn: () => T, send: (frame: JsonValue) => void): T {
      return runWithConsoleTransport(fn, (level, format) => {
        if (!enabled) return;
        const isLogged = isWorkerConsoleLevelEnabled(level);
        if (
          !budget.take("project", undefined, isLogged ? undefined : WORKER_CONSOLE_UNLOGGED_LIMIT)
        ) {
          if (isLogged && budget.warnOnce("project")) {
            send(executorToolJson({ type: "console", level: "warn", message: "", limited: true }));
          }
          return;
        }
        const message = sanitizeUrlCredentials(format());
        if (message.length <= WORKER_CONSOLE_MESSAGE_LIMIT) {
          send(executorToolJson({ type: "console", level, message }));
        }
      });
    },
  };
}

/** The host supplies all identity fields, including the tool named by this call. */
export function recordToolConsole(
  projectId: string,
  runId: string,
  toolName: string,
  value: JsonValue,
): void {
  const parsed = getConsoleFrame().safeParse(value);
  if (!parsed.success) return;
  const { level, message, limited } = parsed.data;
  if (limited && (level !== "warn" || message !== "")) return;
  const logger = getBaseLogger("SERVER").child({
    project_id: projectId,
    run_id: runId,
    tool_name: toolName,
    event_kind: "route_console",
    user_visible: "true",
  });
  const isLogged = isWorkerConsoleLevelEnabled(level);
  const accepted = !limited &&
    projectConsoleBudget.take(
      projectId,
      undefined,
      isLogged ? undefined : WORKER_CONSOLE_UNLOGGED_LIMIT,
    );
  if (!accepted && !isLogged) return;
  if (!accepted) {
    if (projectConsoleBudget.warnOnce(projectId)) logger.warn(WORKER_CONSOLE_LIMIT_MESSAGE);
    return;
  }
  logger[getLoggedLevel(level)](message);
}
