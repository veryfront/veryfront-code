/**
 * Per-run record of tools that failed with an error a retry cannot fix.
 *
 * Once a tool throws a {@link PermanentToolError}, the run does not call it
 * again and does not delegate it to a child agent. Each refusal is itself a
 * permanent tool error whose message tells the model to report the failure,
 * so the user hears that the tool failed instead of an answer that reads as
 * if the tool ran and found nothing.
 *
 * The run is identified by its message history array, the same owner the
 * runtime already uses for terminal dispatch admission. A new run starts with
 * a new array and so with an empty record.
 */
import { isPermanentToolError, PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";

const INVOKE_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "invoke_agent",
  "veryfront__invoke_agent",
]);
const CANONICAL_TOOL_PREFIX = "veryfront__";

const failuresByRun = new WeakMap<object, Map<string, string>>();

function reportInstruction(toolName: string): string {
  return `Tell the user that ${toolName} failed. ` +
    "Do not answer as if it ran and found nothing.";
}

function findFailure(
  failures: ReadonlyMap<string, string>,
  toolName: string,
): { toolName: string; message: string } | undefined {
  for (const name of [toolName, `${CANONICAL_TOOL_PREFIX}${toolName}`]) {
    const message = failures.get(name);
    if (message !== undefined) return { toolName: name, message };
  }
  return undefined;
}

function requestedChildToolNames(args: Record<string, unknown>): string[] {
  const tools = args.tools;
  if (!Array.isArray(tools)) return [];
  return tools.filter((name): name is string => typeof name === "string");
}

/**
 * Refuse a call to a tool that already failed permanently in this run, or a
 * delegation that asks a child agent for such a tool. Returns the error to
 * report in place of executing the call, or `undefined` to run it.
 */
export function refuseCallAfterPermanentToolFailure(
  run: object,
  toolName: string,
  args: Record<string, unknown>,
): PermanentToolError | undefined {
  const failures = failuresByRun.get(run);
  if (failures === undefined) return undefined;
  const own = findFailure(failures, toolName);
  if (own !== undefined) {
    return new PermanentToolError(
      `Tool "${own.toolName}" was not called: it already failed in this run ` +
        `and a retry cannot fix it (${own.message}). ${reportInstruction(own.toolName)}`,
    );
  }
  if (!INVOKE_AGENT_TOOL_NAMES.has(toolName)) return undefined;
  for (const requested of requestedChildToolNames(args)) {
    const delegated = findFailure(failures, requested);
    if (delegated === undefined) continue;
    return new PermanentToolError(
      `The agent was not invoked: it was asked to use tool "${delegated.toolName}", ` +
        `which already failed in this run and a retry cannot fix it (${delegated.message}). ` +
        reportInstruction(delegated.toolName),
    );
  }
  return undefined;
}

/**
 * Record a permanent failure for the run and return the error to report to the
 * model. Any other error is returned unchanged.
 */
export function recordPermanentToolFailure(
  run: object,
  toolName: string,
  error: unknown,
): unknown {
  if (!isPermanentToolError(error)) return error;
  let failures = failuresByRun.get(run);
  if (failures === undefined) {
    failures = new Map();
    failuresByRun.set(run, failures);
  }
  if (!failures.has(toolName)) failures.set(toolName, error.message);
  return new PermanentToolError(
    `Tool "${toolName}" failed and a retry cannot fix it: ${error.message}. ` +
      "Do not call it again in this run or ask another agent to call it. " +
      reportInstruction(toolName),
    { cause: error },
  );
}
