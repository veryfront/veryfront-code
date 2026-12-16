/**
 * Per-run record of tools that failed with an error a retry cannot fix.
 *
 * Once a tool throws a {@link PermanentToolError}, the run does not call it
 * again, whatever the arguments, and does not delegate it to a child agent.
 * Each refusal is itself a permanent tool error whose message tells the model
 * to report the failure, so the user hears that the tool failed instead of an
 * answer that reads as if the tool ran and found nothing.
 *
 * The record belongs to one agent runtime: its loop, its resume from a pause
 * or recovery checkpoint (the record is saved in the checkpoint), and the
 * steps of its fork (the fork passes its record to every step). It is not
 * shared with a delegated child or with a parent. Their catalogs are their
 * own, and a tool name in one agent may be a different tool in another. A
 * child that hits a permanent failure stops calling the tool itself and
 * reports the failure in its result, which is what the parent's model sees.
 *
 * A tool is identified by its name in the runtime's catalog. A bare name and
 * its `veryfront__` form are the same tool only when the catalog has just one
 * of them, the rule `invoke_agent` uses to resolve its `tools` selectors: an
 * authored `search_knowledge` and the framework's `veryfront__search_knowledge`
 * are separate tools.
 */
import { isPermanentToolError, PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import { platformMcpLegacyName } from "../platform-mcp-tool-source.ts";

const INVOKE_AGENT_TOOL_NAME = "invoke_agent";

/** Whether the runtime's catalog has its own tool of this exact name. */
export type RunHasTool = (toolName: string) => boolean;

type PermanentToolFailure = { toolName: string; message: string };

/** The record as saved in a pause or recovery checkpoint. */
export type SavedPermanentToolFailure = PermanentToolFailure & { key: string };

/**
 * The tool a name reaches: the catalog's own tool of that name, else its own
 * tool under the other form of the name, else the platform tool, which answers
 * to both forms.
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

function requestedChildToolNames(args: Record<string, unknown>): string[] | undefined {
  const tools = args.tools;
  if (!Array.isArray(tools)) return undefined;
  return tools.filter((name): name is string => typeof name === "string");
}

/** The permanent tool failures of one agent runtime's run. */
export class PermanentToolFailureRecord {
  readonly #failures = new Map<string, PermanentToolFailure>();

  #refuseDelegation(
    args: Record<string, unknown>,
    hasTool: RunHasTool,
  ): PermanentToolError | undefined {
    const requested = requestedChildToolNames(args);
    if (requested === undefined) {
      // Without a tools list the child gets this run's catalog, failed tools included.
      const failed = [...this.#failures.values()];
      const names = failed.map((failure) => `"${failure.toolName}"`).join(", ");
      return new PermanentToolError(
        `The agent was not invoked: tool ${names} already failed in this run and a retry ` +
          `cannot fix it (${failed[0]!.message}). A child agent without a "tools" list could ` +
          `call it again; pass a "tools" list that leaves it out. ` +
          reportInstruction(failed[0]!.toolName),
      );
    }
    for (const name of requested) {
      const failure = this.#failures.get(toolKey(name, hasTool));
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
   * delegation that could reach one. Returns the error to report in place of
   * executing the call, or `undefined` to run it.
   */
  refuse(
    toolName: string,
    args: Record<string, unknown>,
    hasTool: RunHasTool,
  ): PermanentToolError | undefined {
    if (this.#failures.size === 0) return undefined;
    const own = this.#failures.get(toolKey(toolName, hasTool));
    if (own !== undefined) {
      return new PermanentToolError(
        `Tool "${toolName}" was not called: it already failed in this run ` +
          `and a retry cannot fix it (${own.message}). ${reportInstruction(toolName)}`,
      );
    }
    return platformMcpLegacyName(toolName) === INVOKE_AGENT_TOOL_NAME
      ? this.#refuseDelegation(args, hasTool)
      : undefined;
  }

  /**
   * Record a permanent failure and return the error to report to the model.
   * Any other error is returned unchanged.
   */
  record(toolName: string, error: unknown, hasTool: RunHasTool): unknown {
    if (!isPermanentToolError(error)) return error;
    const key = toolKey(toolName, hasTool);
    if (!this.#failures.has(key)) this.#failures.set(key, { toolName, message: error.message });
    return new PermanentToolError(
      `Tool "${toolName}" failed and a retry cannot fix it: ${error.message}. ` +
        "Do not call it again in this run or ask another agent to call it. " +
        reportInstruction(toolName),
      { cause: error },
    );
  }

  /** The failures for a pause or recovery checkpoint; `undefined` when none. */
  export(): SavedPermanentToolFailure[] | undefined {
    if (this.#failures.size === 0) return undefined;
    return [...this.#failures].map(([key, failure]) => ({ key, ...failure }));
  }

  /** Restore a checkpoint's failures into the resumed run. */
  restore(saved: readonly SavedPermanentToolFailure[] | undefined): void {
    for (const { key, toolName, message } of saved ?? []) {
      if (!this.#failures.has(key)) this.#failures.set(key, { toolName, message });
    }
  }
}

/** A run is identified by its message history array. */
type RunOwner = readonly unknown[];

const recordsByRun = new WeakMap<RunOwner, PermanentToolFailureRecord>();

/**
 * The record of `run`, chosen on first use: `given` by the runtime's host (the
 * fork whose step it runs), else a new one.
 */
export function permanentToolFailureRecordFor(
  run: RunOwner,
  given?: PermanentToolFailureRecord,
): PermanentToolFailureRecord {
  let record = recordsByRun.get(run);
  if (record === undefined) {
    record = given ?? new PermanentToolFailureRecord();
    recordsByRun.set(run, record);
  }
  return record;
}
