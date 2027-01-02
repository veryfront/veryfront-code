/**
 * Runs a hook of an agent in the project worker.
 *
 * @module agent/hosted/worker-agent-hook-work
 */

import { INVALID_ARGUMENT, NOT_SUPPORTED } from "#veryfront/errors";
import type {
  AgentConfig,
  RuntimeStateRequest,
  ToolExecutionResultRequest,
} from "#veryfront/agent/types.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { NotJsonError, toJson } from "./worker-agent-json.ts";
import type {
  WorkerAgentHookName,
  WorkerAgentToolContext,
  WorkerAgentWorkInput,
} from "./worker-agent-work-protocol.ts";

type HookCall = Extract<WorkerAgentWorkInput, { op: "call-hook" }>;

// Captured before project code runs, which shares these globals.
const { stringify } = JSON;

function assertUnchanged(hook: WorkerAgentHookName, before: string, value: unknown): void {
  if (stringify(value) === before) return;
  throw NOT_SUPPORTED.create({
    detail:
      `${hook} changed the request it received. In a project worker such a change cannot reach the run`,
  });
}

async function notifyToolResult(
  config: AgentConfig,
  { request, context = {} }: HookCall,
  createContext: (context: WorkerAgentToolContext) => ToolExecutionContext,
): Promise<Record<string, never>> {
  const received = { ...request, context: createContext(context) } as ToolExecutionResultRequest;
  // The hook's `context` is its own copy, with the values of the run in its fields.
  const shared = [received.input, received.result, context];
  const before = stringify(shared);
  await config.onToolResult!(received);
  assertUnchanged("onToolResult", before, shared);
  return {};
}

async function resolveRuntimeState(config: AgentConfig, { request, context }: HookCall) {
  const { skill, state, ...named } = context ?? {};
  const given = context && { ...state, ...named, ...skill };
  const received = { ...request, ...(given ? { context: given } : {}) } as RuntimeStateRequest;
  // The list is the hook's own. Its messages are those of the run.
  const messages = [...received.messages];
  const before = { messages: stringify(messages), context: stringify(given) };
  const resolved = await config.resolveRuntimeState!(received);
  assertUnchanged("resolveRuntimeState", before.messages, messages);
  // The run keeps the context it passed, with what the hook changed in it.
  const changed = stringify(given) === before.context ? undefined : given;
  return toJson({
    system: resolved?.system ?? undefined,
    structuredSystem: resolved?.structuredSystem ?? undefined,
    context: resolved?.context ?? changed,
  });
}

/** Call the hook `call` names and return what the run takes from it. */
export async function callWorkerAgentHook(
  config: AgentConfig,
  call: HookCall,
  createContext: (context: WorkerAgentToolContext) => ToolExecutionContext,
): Promise<unknown> {
  const { hook } = call;
  if (typeof config[hook] !== "function") {
    throw INVALID_ARGUMENT.create({ detail: `The agent has no ${hook} hook` });
  }
  if (hook === "onToolResult") return await notifyToolResult(config, call, createContext);
  try {
    return await resolveRuntimeState(config, call);
  } catch (error) {
    if (!(error instanceof NotJsonError)) throw error;
    throw NOT_SUPPORTED.create({
      detail: "resolveRuntimeState returned a value that has no JSON form",
    });
  }
}
