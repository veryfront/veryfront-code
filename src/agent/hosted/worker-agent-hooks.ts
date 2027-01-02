/**
 * Server side of the agent hooks that run in the project worker.
 *
 * @module agent/hosted/worker-agent-hooks
 */

import { isDeepStrictEqual } from "node:util";
import { readRuntimeStateSignal } from "#veryfront/agent/runtime/runtime-state-signal.ts";
import type {
  AgentConfig,
  ResolvedRuntimeState,
  RuntimeStateRequest,
  ToolExecutionResultRequest,
} from "#veryfront/agent/types.ts";
import { tryGetCacheKeyContext } from "#veryfront/cache/cache-key-builder.ts";
import { INVALID_ARGUMENT, NOT_SUPPORTED } from "#veryfront/errors";
import { limitDiagnosticText } from "#veryfront/errors/diagnostic-policy.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import type { WorkerHostServices } from "#veryfront/security/sandbox/worker-types.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { readSignal } from "#veryfront/utils/legacy-signal.ts";
import { createProjectApiServices } from "./worker-agent-project-services.ts";
import type { RunWorkerAgentWork } from "./worker-agent-stand-ins.ts";
import {
  getWorkerRuntimeStateSchema,
  type WorkerAgentHookName,
  type WorkerAgentToolContext,
} from "./worker-agent-work-protocol.ts";

/**
 * Context fields a hook added. The server keeps them apart from its own fields, never reads
 * them, and gives them back to the project's tools and hooks in the same run.
 */
const HOOK_STATE = Symbol("veryfront.project-worker.hook-state");

/** Fields of a run's context that the server acts on, so a hook cannot set them. */
const SERVER_CONTEXT_FIELDS: ReadonlySet<string> = new Set([
  "agentId",
  "runId",
  "runIdBindsToolAuthorization",
  "toolCallId",
  "projectId",
  "projectSlug",
  "projectReference",
  "userId",
  "authToken",
  "hasExplicitCredential",
  "apiUrl",
  "productionMode",
  "releaseId",
  "branch",
  "branchId",
  "environmentName",
  "conversationId",
  "parentRunId",
  "parentMessageId",
  "activeSkillId",
  "activeSkillToolAvailability",
  "allowedSkillIds",
  "availableSkillIds",
  "asPerson",
  "requestToolApproval",
  "executePlatformTool",
  "publishDataEvent",
  "progressToken",
  "blobStorage",
  "signal",
  "abortSignal",
  "runtimeObservations",
  "submittedFormInputResult",
  "hasSubmittedFormInputResult",
  "throwOnRefusal",
  "veryfrontInvocationContext",
  "veryfront_invocation_context",
]);

/** Fields of an AG-UI run that do not reach the worker. A run without them leaves the names free. */
const AG_UI_CONTEXT_FIELDS = ["threadId", "state", "context", "forwardedProps", "agUi"];

const isServerField = (name: string) =>
  SERVER_CONTEXT_FIELDS.has(name) || name.startsWith("__vf") || name.startsWith("__veryfront");

/** The fields that a hook of the agent added to the context of this run. */
export function readWorkerHookState(
  context: ToolExecutionContext | undefined,
): Record<string, JsonValue> | undefined {
  return (context as { [HOOK_STATE]?: Record<string, JsonValue> } | undefined)?.[HOOK_STATE];
}

function refuseContextChange(change: "set" | "remove", name: string): never {
  throw NOT_SUPPORTED.create({
    detail: `resolveRuntimeState cannot ${change} "${
      limitDiagnosticText(name)
    }" of the context in a project worker`,
  });
}

/** The run's context with the fields a hook returned. The server's own fields stay as they are. */
function withHookState(
  context: Record<string, unknown> | undefined,
  sent: WorkerAgentToolContext | undefined,
  returned: Record<string, JsonValue>,
): Record<string, unknown> {
  const { skill, state: _state, ...named } = sent ?? {};
  const given: Record<string, unknown> = { ...named, ...skill };
  for (const [name, value] of Object.entries(given)) {
    if (value !== undefined && !Object.hasOwn(returned, name)) refuseContextChange("remove", name);
  }
  const hidden = AG_UI_CONTEXT_FIELDS.filter((name) => context?.[name] !== undefined);
  const state = new Map<string, JsonValue>();
  for (const [name, value] of Object.entries(returned)) {
    if (hidden.includes(name)) refuseContextChange("set", name);
    if (!isServerField(name)) state.set(name, value);
    else if (!isDeepStrictEqual(value, given[name])) refuseContextChange("set", name);
  }
  return { ...context, [HOOK_STATE]: Object.fromEntries(state) };
}

interface HookOptions {
  exportName: string;
  run: RunWorkerAgentWork;
  /** The part of a context that project code may read. */
  toContext: (context: ToolExecutionContext | undefined) => WorkerAgentToolContext;
  /** The host services of a tool that runs with this context. */
  createHostServices: (context: ToolExecutionContext | undefined) => WorkerHostServices;
}

function createToolResultHook(
  { exportName, run, toContext, createHostServices }: HookOptions,
): NonNullable<AgentConfig["onToolResult"]> {
  return async ({ context, ...request }: ToolExecutionResultRequest) => {
    await run({
      op: "call-hook",
      exportName,
      hook: "onToolResult",
      request,
      context: toContext(context),
    }, {
      signal: readSignal(context),
      // A platform operation is granted to a call of a tool, which has ended.
      hostServices: createHostServices(context && { ...context, executePlatformTool: undefined }),
    });
  };
}

function createRuntimeStateHook(
  { exportName, run, toContext }: HookOptions,
): NonNullable<AgentConfig["resolveRuntimeState"]> {
  return async (received: RuntimeStateRequest): Promise<ResolvedRuntimeState> => {
    const { context, ...request } = received;
    const sent = context && toContext(context);
    const output = snapshotBoundedJsonValue(
      await run({
        op: "call-hook",
        exportName,
        hook: "resolveRuntimeState",
        request,
        context: sent,
      }, {
        signal: readRuntimeStateSignal(received),
        // The project that a tool call of the run gets.
        hostServices: createProjectApiServices({
          ...context,
          projectId: tryGetCacheKeyContext()?.projectId ??
            (context as ToolExecutionContext | undefined)?.projectId,
        }),
      }),
    );
    if (!output.success) {
      throw INVALID_ARGUMENT.create({ detail: "The runtime state exceeds the size limit" });
    }
    const state = getWorkerRuntimeStateSchema().safeParse(output.value);
    if (!state.success) throw INVALID_ARGUMENT.create({ detail: "Invalid runtime state" });
    const { context: returned, ...system } = state.data;
    return {
      ...system,
      ...(returned ? { context: withHookState(context, sent, returned) } : {}),
    };
  };
}

/** The hooks an agent declares, as functions that run them in the project worker. */
export function createWorkerAgentHooks(
  names: readonly WorkerAgentHookName[],
  options: HookOptions,
): Pick<AgentConfig, WorkerAgentHookName> {
  return {
    ...(names.includes("onToolResult") ? { onToolResult: createToolResultHook(options) } : {}),
    ...(names.includes("resolveRuntimeState")
      ? { resolveRuntimeState: createRuntimeStateHook(options) }
      : {}),
  };
}
