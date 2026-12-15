/**
 * Per-run record of tools that failed with an error a retry cannot fix.
 *
 * Once a tool throws a {@link PermanentToolError}, the run does not call it
 * again, whatever the arguments, and does not let a child agent reach it. Each
 * refusal is itself a permanent tool error whose message tells the model to
 * report the failure, so the user hears that the tool failed instead of an
 * answer that reads as if the tool ran and found nothing.
 *
 * The run is identified by its message history array, the same owner the
 * runtime already uses for terminal dispatch admission. A run resumed from a
 * pause or recovery checkpoint gets a new array, so the record is saved in the
 * checkpoint and restored with it.
 *
 * Child agents that run in-process during a tool call share the parent's
 * record through an async context: the child refuses tools that already
 * failed in the parent, and a failure in the child stops the parent too. A
 * child that runs elsewhere (a durable child run) cannot see the record, so
 * `invoke_agent` is refused unless its `tools` list leaves every failed tool
 * out.
 *
 * A tool is identified by the name it has in the run's catalog. A bare name
 * and its `veryfront__` form are the same tool only when the catalog has just
 * one of them, the rule `invoke_agent` uses to resolve its `tools` selectors:
 * an authored `search_knowledge` and the framework's
 * `veryfront__search_knowledge` are separate tools.
 */
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { isPermanentToolError, PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import { platformMcpLegacyName } from "../platform-mcp-tool-source.ts";

const INVOKE_AGENT_TOOL_NAME = "invoke_agent";

/** The run's message history array. */
type RunOwner = readonly unknown[];

/** Whether the run's catalog has its own tool of this exact name. */
export type RunHasTool = (toolName: string) => boolean;

type PermanentToolFailure = { toolName: string; message: string };
type FailureRecord = Map<string, PermanentToolFailure>;

/** The record as saved in a pause or recovery checkpoint. */
export type SavedPermanentToolFailure = PermanentToolFailure & { key: string };

const failuresByRun = new WeakMap<RunOwner, FailureRecord>();
const sharedRecord = createPrivateAsyncLocalStorage<FailureRecord>();

/**
 * The identity of the tool a name reaches: the catalog's own tool of that name,
 * else its own tool under the other form of the name, else the platform tool,
 * which answers to both forms.
 */
function toolKey(toolName: string, hasTool: RunHasTool): string {
  if (hasTool(toolName)) return toolName;
  const bare = platformMcpLegacyName(toolName);
  const other = bare === toolName ? `veryfront__${toolName}` : bare;
  return hasTool(other) ? other : bare;
}

function reportInstruction(toolName: string): string {
  return `Tell the user that ${toolName} failed. ` +
    "Do not answer as if it ran and found nothing.";
}

function recordFor(run: RunOwner): FailureRecord {
  let failures = failuresByRun.get(run);
  if (failures === undefined) {
    // A run that starts inside another run's tool call shares its record.
    failures = sharedRecord.getStore() ?? new Map();
    failuresByRun.set(run, failures);
  }
  return failures;
}

/**
 * Run a tool call of `run` so that agent runs it starts in-process share the
 * run's permanent failure record.
 */
export function runWithPermanentToolFailureRecord<T>(run: RunOwner, fn: () => T): T {
  return sharedRecord.run(recordFor(run), fn);
}

function requestedChildToolNames(args: Record<string, unknown>): string[] | undefined {
  const tools = args.tools;
  if (!Array.isArray(tools)) return undefined;
  return tools.filter((name): name is string => typeof name === "string");
}

function refuseDelegation(
  failures: FailureRecord,
  args: Record<string, unknown>,
  hasTool: RunHasTool,
): PermanentToolError | undefined {
  const requested = requestedChildToolNames(args);
  if (requested === undefined) {
    // Without a tools list the child gets the inherited catalog, failed tools included.
    const failed = [...failures.values()];
    const names = failed.map((failure) => `"${failure.toolName}"`).join(", ");
    return new PermanentToolError(
      `The agent was not invoked: tool ${names} already failed in this run and a retry ` +
        `cannot fix it (${failed[0]!.message}). A child agent without a "tools" list could ` +
        `call it again; pass a "tools" list that leaves it out. ` +
        reportInstruction(failed[0]!.toolName),
    );
  }
  for (const name of requested) {
    const failure = failures.get(toolKey(name, hasTool));
    if (failure === undefined) continue;
    return new PermanentToolError(
      `The agent was not invoked: it was asked to use tool "${name}", ` +
        `which already failed in this run and a retry cannot fix it (${failure.message}). ` +
        reportInstruction(name),
    );
  }
  return undefined;
}

/**
 * Refuse a call to a tool that already failed permanently in this run, or a
 * delegation that could reach such a tool. Returns the error to report in
 * place of executing the call, or `undefined` to run it.
 */
export function refuseCallAfterPermanentToolFailure(
  run: RunOwner,
  toolName: string,
  args: Record<string, unknown>,
  hasTool: RunHasTool,
): PermanentToolError | undefined {
  const failures = recordFor(run);
  if (failures.size === 0) return undefined;
  const key = toolKey(toolName, hasTool);
  const own = failures.get(key);
  if (own !== undefined) {
    return new PermanentToolError(
      `Tool "${toolName}" was not called: it already failed in this run ` +
        `and a retry cannot fix it (${own.message}). ${reportInstruction(toolName)}`,
    );
  }
  return platformMcpLegacyName(toolName) === INVOKE_AGENT_TOOL_NAME
    ? refuseDelegation(failures, args, hasTool)
    : undefined;
}

/**
 * Record a permanent failure for the run and return the error to report to the
 * model. Any other error is returned unchanged.
 */
export function recordPermanentToolFailure(
  run: RunOwner,
  toolName: string,
  error: unknown,
  hasTool: RunHasTool,
): unknown {
  if (!isPermanentToolError(error)) return error;
  const failures = recordFor(run);
  const key = toolKey(toolName, hasTool);
  if (!failures.has(key)) failures.set(key, { toolName, message: error.message });
  return new PermanentToolError(
    `Tool "${toolName}" failed and a retry cannot fix it: ${error.message}. ` +
      "Do not call it again in this run or ask another agent to call it. " +
      reportInstruction(toolName),
    { cause: error },
  );
}

/** The run's record for its pause or recovery checkpoint; `undefined` when empty. */
export function exportPermanentToolFailures(
  run: RunOwner,
): SavedPermanentToolFailure[] | undefined {
  const failures = failuresByRun.get(run);
  if (failures === undefined || failures.size === 0) return undefined;
  return [...failures].map(([key, failure]) => ({ key, ...failure }));
}

/** Restore a checkpoint's record into the resumed run. */
export function restorePermanentToolFailures(
  run: RunOwner,
  saved: readonly SavedPermanentToolFailure[] | undefined,
): void {
  if (saved === undefined || saved.length === 0) return;
  const failures = recordFor(run);
  for (const { key, toolName, message } of saved) {
    if (!failures.has(key)) failures.set(key, { toolName, message });
  }
}
