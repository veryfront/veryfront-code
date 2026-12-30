/**
 * Works out what a remote tool call sends before it is sent, so an approval can show it.
 *
 * A source may complete or rename the arguments of a call. A source that does registers its
 * preparation here, and each wrapper around it adds its own part. The prepared call then sends
 * exactly the input it names: nothing is worked out a second time.
 *
 * @module tool/prepared-remote-call
 */

import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { snapshotToolApprovalArguments } from "./approval.ts";
import type { RemoteToolSource, ToolExecutionContext } from "./types.ts";

/** @internal One remote call whose name and input are final. */
export interface PreparedRemoteToolCall {
  /** The name the innermost source is called with. */
  readonly toolName: string;
  /** The input the innermost source is called with. */
  readonly input: Record<string, unknown>;
  /** Send exactly this call. `context` is the caller's context, as `executeTool` takes it. */
  execute(context: ToolExecutionContext | undefined): Promise<unknown>;
}

/** Prepares one call, or answers undefined for a call the source sends as it is. */
type PrepareRemoteToolCall = (
  toolName: string,
  args: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
) => Promise<PreparedRemoteToolCall | undefined>;

const preparations = createPrivateWeakStore<RemoteToolSource, PrepareRemoteToolCall>();

/** @internal Record how `source` prepares its calls. */
export function registerRemoteCallPreparation<T extends RemoteToolSource>(
  source: T,
  prepare: PrepareRemoteToolCall,
): T {
  preparations.set(source, prepare);
  return source;
}

/** @internal The prepared call, or undefined when `source` sends it as it is or cannot tell. */
export async function prepareRemoteToolCall(
  source: RemoteToolSource,
  toolName: string,
  args: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
): Promise<PreparedRemoteToolCall | undefined> {
  return await preparations.get(source)?.(toolName, args, context);
}

/** @internal As {@link prepareRemoteToolCall}, for a wrapper whose own part of the preparation is done. */
export async function prepareInnerRemoteToolCall(
  source: RemoteToolSource,
  toolName: string,
  args: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
): Promise<PreparedRemoteToolCall> {
  const prepared = await prepareRemoteToolCall(source, toolName, args, context);
  if (prepared) return prepared;
  // Nobody else holds this copy, so it cannot change while an approval is pending.
  const input = snapshotToolApprovalArguments(toolName, args);
  return {
    toolName,
    input,
    execute: async (current) => await source.executeTool(toolName, input, current),
  };
}

/**
 * @internal Keep the preparation of `source` on a wrapper that sends every call on with the same name and arguments.
 * `check` runs before the call is prepared and again before it is sent; `bind` is the context the wrapper sends with.
 */
export function inheritRemoteCallPreparation<T extends RemoteToolSource>(
  source: RemoteToolSource,
  wrapper: T,
  options: {
    check?: (toolName: string, context: ToolExecutionContext | undefined) => void | Promise<void>;
    bind?: (context: ToolExecutionContext | undefined) => ToolExecutionContext | undefined;
  } = {},
): T {
  if (!preparations.get(source)) return wrapper;
  const { check, bind = (context) => context } = options;
  return registerRemoteCallPreparation(wrapper, async (toolName, args, context) => {
    await check?.(toolName, context);
    const inner = await prepareRemoteToolCall(source, toolName, args, bind(context));
    return inner && {
      ...inner,
      execute: async (current) => {
        await check?.(toolName, current);
        return await inner.execute(bind(current));
      },
    };
  });
}
