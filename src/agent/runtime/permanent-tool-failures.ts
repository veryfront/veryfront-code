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
 * runtime already uses for terminal dispatch admission. The record lasts for
 * one runtime invocation: a new run, or a run resumed from a checkpoint after
 * an approval or a parked tool, starts with an empty record.
 *
 * Child agents that run in-process during a tool call share the parent's
 * record through an async context: the child refuses tools that already
 * failed in the parent, and a failure in the child stops the parent too. A
 * child that runs elsewhere (a durable child run) cannot see the record, so
 * `invoke_agent` is refused unless its `tools` list leaves every failed tool
 * out.
 *
 * Tool names are compared in their bare form, so `search_knowledge` and
 * `veryfront__search_knowledge` are the same tool.
 */
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { isPermanentToolError, PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import { platformMcpLegacyName } from "../platform-mcp-tool-source.ts";

const INVOKE_AGENT_TOOL_NAME = "invoke_agent";

/** The run's message history array. */
type RunOwner = readonly unknown[];

type FailureRecord = Map<string, { toolName: string; message: string }>;

const failuresByRun = new WeakMap<RunOwner, FailureRecord>();
const sharedRecord = createPrivateAsyncLocalStorage<FailureRecord>();

function toolKey(toolName: string): string {
  return platformMcpLegacyName(toolName);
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
    const failure = failures.get(toolKey(name));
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
): PermanentToolError | undefined {
  const failures = recordFor(run);
  if (failures.size === 0) return undefined;
  const key = toolKey(toolName);
  const own = failures.get(key);
  if (own !== undefined) {
    return new PermanentToolError(
      `Tool "${toolName}" was not called: it already failed in this run ` +
        `and a retry cannot fix it (${own.message}). ${reportInstruction(toolName)}`,
    );
  }
  return key === INVOKE_AGENT_TOOL_NAME ? refuseDelegation(failures, args) : undefined;
}

/**
 * Record a permanent failure for the run and return the error to report to the
 * model. Any other error is returned unchanged.
 */
export function recordPermanentToolFailure(
  run: RunOwner,
  toolName: string,
  error: unknown,
): unknown {
  if (!isPermanentToolError(error)) return error;
  const failures = recordFor(run);
  const key = toolKey(toolName);
  if (!failures.has(key)) failures.set(key, { toolName, message: error.message });
  return new PermanentToolError(
    `Tool "${toolName}" failed and a retry cannot fix it: ${error.message}. ` +
      "Do not call it again in this run or ask another agent to call it. " +
      reportInstruction(toolName),
    { cause: error },
  );
}
