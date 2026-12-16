/**
 * Per-run record of tools that failed with an error a retry cannot fix.
 *
 * Once a tool throws a {@link PermanentToolError}, the run does not call it
 * again, whatever the arguments, and does not let a child agent reach it. Each
 * refusal is itself a permanent tool error whose message tells the model to
 * report the failure, so the user hears that the tool failed instead of an
 * answer that reads as if the tool ran and found nothing.
 *
 * One {@link PermanentToolFailureRecord} belongs to one run. A runtime gets it
 * from {@link permanentToolFailureRecordFor} and nowhere else: the record its
 * host passed in (the steps of one fork share the fork's record), else the
 * record of the run whose tool call started it (an in-process child agent),
 * else a new one. A run resumed from a pause or recovery checkpoint gets the
 * saved failures back.
 *
 * A failure belongs to the tool binding that failed, not to its name. Each
 * binding has one key, a string, used in memory, in a checkpoint and by every
 * run that shares the record, so a restored record needs no rebinding:
 *
 * - A tool the agent binds itself (an object in its `tools` config, or a
 *   framework tool built for it) is keyed by the agent that registered the
 *   implementation first and the name it registered it under. An agent
 *   registers its configured tools when it is defined, so the key does not
 *   depend on which run calls the tool first, and a process that defines the
 *   same agents again derives the same keys. A child that inherits the
 *   implementation shares its key; a child with its own tool of the same name
 *   has its own key.
 * - A registry tool is one implementation for every agent that names it.
 * - Any other name reaches the platform tool, which answers to its bare and
 *   `veryfront__` forms alike.
 *
 * A bare name and its `veryfront__` form reach the same binding only when the
 * catalog binds just one of them, the rule `invoke_agent` uses to resolve its
 * `tools` selectors.
 *
 * A child that runs elsewhere (a durable child run) cannot see the record, so
 * `invoke_agent` is refused unless its `tools` list leaves every failed tool
 * out.
 */
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { isPermanentToolError, PermanentToolError } from "#veryfront/tool/permanent-tool-error.ts";
import type { Tool } from "#veryfront/tool";
import { platformMcpLegacyName } from "../platform-mcp-tool-source.ts";

const INVOKE_AGENT_TOOL_NAME = "invoke_agent";

/**
 * What a name in the run's catalog is bound to: a tool the agent bound itself
 * (`agentId` and its `implementation`), or a registry tool shared by every
 * agent. `undefined` when the catalog binds nothing to the name.
 */
export type ToolBinding = { agentId: string; implementation: Tool } | { registry: true };

/** The run's catalog: what it binds to an exact tool name. */
export type RunToolBindings = (toolName: string) => ToolBinding | undefined;

type PermanentToolFailure = { toolName: string; message: string };

/** The record as saved in a pause or recovery checkpoint. */
export type SavedPermanentToolFailure = PermanentToolFailure & { key: string };

/** The key of each implementation, set by the first agent that registers it. */
const implementationKeys = new WeakMap<Tool, string>();

/**
 * Register an implementation that `agentId` binds to `toolName`. The first
 * registration names the binding; later agents that bind the same
 * implementation share its key.
 */
export function registerToolBinding(
  implementation: Tool,
  agentId: string,
  toolName: string,
): string {
  let key = implementationKeys.get(implementation);
  if (key === undefined) {
    key = `agent:${agentId}:${toolName}`;
    implementationKeys.set(implementation, key);
  }
  return key;
}

/**
 * The key of the binding a name reaches: the catalog's own binding of that
 * name, else its own binding under the other form of the name, else the
 * platform tool.
 */
function bindingKey(toolName: string, bindings: RunToolBindings): string {
  const bare = platformMcpLegacyName(toolName);
  const other = bare === toolName ? `veryfront__${toolName}` : bare;
  const name = bindings(toolName) === undefined ? other : toolName;
  const binding = bindings(name);
  if (binding === undefined) return `platform:${bare}`;
  if ("registry" in binding) return `registry:${name}`;
  return registerToolBinding(binding.implementation, binding.agentId, name);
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

/** The permanent tool failures of one run. */
export class PermanentToolFailureRecord {
  readonly #failures = new Map<string, PermanentToolFailure>();

  #find(toolName: string, bindings: RunToolBindings): PermanentToolFailure | undefined {
    return this.#failures.get(bindingKey(toolName, bindings));
  }

  #refuseDelegation(
    args: Record<string, unknown>,
    bindings: RunToolBindings,
  ): PermanentToolError | undefined {
    const requested = requestedChildToolNames(args);
    if (requested === undefined) {
      // Without a tools list the child gets this run's catalog, failed tools included.
      const failed = [...this.#failures.values()].filter((failure) =>
        this.#find(failure.toolName, bindings) === failure
      );
      if (failed.length === 0) return undefined;
      const names = failed.map((failure) => `"${failure.toolName}"`).join(", ");
      return new PermanentToolError(
        `The agent was not invoked: tool ${names} already failed in this run and a retry ` +
          `cannot fix it (${failed[0]!.message}). A child agent without a "tools" list could ` +
          `call it again; pass a "tools" list that leaves it out. ` +
          reportInstruction(failed[0]!.toolName),
      );
    }
    for (const name of requested) {
      const failure = this.#find(name, bindings);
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
   * Refuse a call to a tool binding that already failed permanently in this
   * run, or a delegation that could reach one. Returns the error to report in
   * place of executing the call, or `undefined` to run it.
   */
  refuse(
    toolName: string,
    args: Record<string, unknown>,
    bindings: RunToolBindings,
  ): PermanentToolError | undefined {
    if (this.#failures.size === 0) return undefined;
    const own = this.#find(toolName, bindings);
    if (own !== undefined) {
      return new PermanentToolError(
        `Tool "${toolName}" was not called: it already failed in this run ` +
          `and a retry cannot fix it (${own.message}). ${reportInstruction(toolName)}`,
      );
    }
    return platformMcpLegacyName(toolName) === INVOKE_AGENT_TOOL_NAME
      ? this.#refuseDelegation(args, bindings)
      : undefined;
  }

  /**
   * Record a permanent failure of the binding and return the error to report
   * to the model. Any other error is returned unchanged.
   */
  record(toolName: string, error: unknown, bindings: RunToolBindings): unknown {
    if (!isPermanentToolError(error)) return error;
    const key = bindingKey(toolName, bindings);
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
const toolCallRecord = createPrivateAsyncLocalStorage<PermanentToolFailureRecord>();

/**
 * The record of `run`, chosen on first use: `given` by its host, else the
 * record of the run whose tool call started it, else a new one.
 */
export function permanentToolFailureRecordFor(
  run: RunOwner,
  given?: PermanentToolFailureRecord,
): PermanentToolFailureRecord {
  let record = recordsByRun.get(run);
  if (record === undefined) {
    record = given ?? toolCallRecord.getStore() ?? new PermanentToolFailureRecord();
    recordsByRun.set(run, record);
  }
  return record;
}

/** The record of the run whose tool call is executing, if any. */
export function currentPermanentToolFailureRecord(): PermanentToolFailureRecord | undefined {
  return toolCallRecord.getStore();
}

/** Run a tool call so that agent runs it starts in-process share `record`. */
export function runWithPermanentToolFailureRecord<T>(
  record: PermanentToolFailureRecord,
  fn: () => T,
): T {
  return toolCallRecord.run(record, fn);
}
