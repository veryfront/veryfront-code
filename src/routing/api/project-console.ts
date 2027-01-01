/** Console capture for a project's own functions, sharing the worker's project budget. */
import {
  type ConsoleCaptureFields,
  getConsoleCaptureFields,
  runWithRouteConsoleCapture,
} from "./route-console.ts";
import {
  projectConsoleBudget,
  WORKER_CONSOLE_LIMIT_MESSAGE,
} from "#veryfront/security/sandbox/worker-console.ts";
import { getRequestContext } from "#veryfront/utils/logger/request-context.ts";
import type { Logger } from "#veryfront/utils/logger/logger.ts";

/** Capture only the callback, keeping attribution from an enclosing project call. */
export function runProjectCode<T>(fn: () => T, fields: ConsoleCaptureFields = {}): T {
  const request = getRequestContext();
  const project = request?.projectId ?? request?.projectSlug ?? "";
  const accepts = (logger: Logger): boolean => {
    if (projectConsoleBudget.take(project)) return true;
    if (projectConsoleBudget.warnOnce(project)) logger.warn(WORKER_CONSOLE_LIMIT_MESSAGE);
    return false;
  };
  return runWithRouteConsoleCapture(fn, {
    fields: { ...getConsoleCaptureFields(), ...fields },
    accepts,
  });
}
