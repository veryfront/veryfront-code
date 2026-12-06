import { primordialArrayValues } from "#veryfront/platform/compat/primordials/array.ts";
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import type { AgentRuntime } from "#veryfront/agent/runtime/index.ts";
import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import type { Message } from "../types.ts";
import type { RuntimeGenerateTextResult } from "../runtime/runtime-tool-types.ts";
import type { AgUiRuntimeStreamEvent } from "../ag-ui/encoder.ts";
import { parseDataStreamSseEvents } from "../streaming/data-stream.ts";
import {
  closePrivateStream,
  createPrivateReadableStream,
  enqueuePrivateStream,
  errorPrivateStream,
  getPrivateStreamReader,
} from "#veryfront/security/private-stream.ts";
import { createPrivateTextDecoder } from "#veryfront/security/private-text.ts";

export interface LocalChildResult {
  text: string;
  data?: unknown;
  object?: unknown;
  /** Absent when a canonical replay receipt does not include historical metadata. */
  toolCalls?: number;
  status: string;
}

export interface LocalChildInvocation {
  agentId: string;
  input: string;
  toolName: string;
  toolInput: unknown;
  context?: ToolExecutionContext;
  execute: (control?: {
    signal?: AbortSignal;
    runId?: string;
    onEvent?: (event: AgUiRuntimeStreamEvent) => Promise<void>;
    resolveModelRuntime?: import("../runtime/model-transport.ts").AgentModelRuntimeResolver;
  }) => Promise<LocalChildResult>;
}

type Scope = {
  active: boolean;
  runtime?: AgentRuntime;
  execute: (input: LocalChildInvocation) => Promise<LocalChildResult>;
  observe?: (event: AgUiRuntimeStreamEvent) => Promise<void>;
  createObserver?: () => NonNullable<Scope["observe"]>;
  automaticStreamObservation?: boolean;
  admitTool?: (id: string, name: string, input: unknown) => Promise<void>;
};
const scopes = createPrivateAsyncLocalStorage<Scope>();
const run = scopes.run;
const getStore = scopes.getStore;
const apply = Reflect.apply;
const objectHasOwn = Object.hasOwn;

/** Private host boundary for the existing local delegation operation. */
export async function withLocalChildExecution<T>(
  execute: Scope["execute"],
  operation: () => Promise<T>,
  observe?: Scope["observe"],
  admitTool?: Scope["admitTool"],
  createObserver?: Scope["createObserver"],
  lifetime?: AbortSignal,
): Promise<T> {
  const scope: Scope = {
    active: true,
    execute,
    observe,
    admitTool,
    createObserver,
    automaticStreamObservation: true,
  };
  const close = () => {
    scope.active = false;
  };
  if (lifetime?.aborted) close();
  else lifetime?.addEventListener("abort", close, { once: true });
  try {
    return await (apply(run, scopes, [scope, operation]) as Promise<T>);
  } catch (error) {
    close();
    lifetime?.removeEventListener("abort", close);
    throw error;
  } finally {
    if (!lifetime) close();
  }
}

/**
 * Only the active owning runtime may use a host scope while its turn is on the
 * stack; unrelated nested agents keep local semantics. Once that top-level turn
 * returns, the same task execution may observe another top-level agent runtime.
 */
export function withLocalChildRuntime<T>(runtime: AgentRuntime, operation: () => T): T {
  const scope: Scope | undefined = apply(getStore, scopes, []);
  if (!scope?.active) return operation();
  if (scope.runtime !== undefined && scope.runtime !== runtime) {
    return apply(run, scopes, [undefined, operation]) as T;
  }
  if (scope.runtime === runtime) return operation();
  const ownedScope: Scope = {
    ...scope,
    get active() {
      return scope.active;
    },
    runtime,
    observe: scope.createObserver?.() ?? scope.observe,
  };
  return apply(run, scopes, [ownedScope, operation]) as T;
}

/**
 * Whether a model's tool call declares `agentId` as the agent it delegates to.
 *
 * An `agent_id` in the call's input decides on its own. Otherwise the tool name
 * must be the agent's id or the scoped `agent_{id}` name, compared exactly, so
 * an agent whose own id starts with `agent_` is matched as well.
 */
export function toolCallDeclaresAgent(name: string, input: unknown, agentId: string): boolean {
  if (
    input && typeof input === "object" && "agent_id" in input && typeof input.agent_id === "string"
  ) {
    return input.agent_id.trim() === agentId;
  }
  return name === agentId || name === `agent_${agentId}`;
}

export function executeLocalChild(input: LocalChildInvocation): Promise<LocalChildResult> {
  const scope: Scope | undefined = apply(getStore, scopes, []);
  if (!scope) return input.execute();
  if (!scope.active) return Promise.reject(new Error("Local child execution authority has ended."));
  return scope.execute(input);
}

export function withoutAutomaticRuntimeStreamObservation<T>(operation: () => T): T {
  const scope: Scope | undefined = apply(getStore, scopes, []);
  if (!scope?.active || scope.automaticStreamObservation === false) return operation();
  const disabledScope: Scope = {
    ...scope,
    get active() {
      return scope.active;
    },
    automaticStreamObservation: false,
  };
  return apply(run, scopes, [disabledScope, operation]) as T;
}

export function observeRuntimeStream(
  stream: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const scope: Scope | undefined = apply(getStore, scopes, []);
  if (!scope?.active || scope.automaticStreamObservation === false || !scope.observe) return stream;
  const observe = scope.observe;

  const reader = getPrivateStreamReader(stream);
  const decoder = createPrivateTextDecoder();
  let remainder = "";
  let released = false;
  const releaseReader = () => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };
  const observeChunk = async (chunk: Uint8Array | undefined): Promise<void> => {
    remainder += decoder.decode(chunk, { stream: chunk !== undefined });
    const parsed = parseDataStreamSseEvents(chunk === undefined ? `${remainder}\n\n` : remainder);
    remainder = parsed.remainder;
    for (const event of primordialArrayValues(parsed.events)) await observe(event);
  };

  return createPrivateReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            await observeChunk(undefined);
            releaseReader();
            closePrivateStream(controller);
            return;
          }
          await observeChunk(next.value);
          enqueuePrivateStream(controller, next.value);
        } catch (error) {
          try {
            await reader.cancel(error);
          } catch {
            // The observer failure remains the useful error for callers.
          }
          releaseReader();
          errorPrivateStream(controller, error);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          releaseReader();
        }
      },
    },
    { highWaterMark: 0 },
  );
}

/** Observe accepted nonstreaming provider turns through the same private host mirror. */
export async function observeGeneratedAgentTurn(
  messageId: string,
  turn: RuntimeGenerateTextResult & { object?: unknown; objectEncoding?: "snapshot" },
): Promise<void> {
  const scope: Scope | undefined = apply(getStore, scopes, []);
  if (!scope?.active || !scope.observe) return;
  const observe = scope.observe;
  await observe({ type: "message-start", messageId });
  if (turn.reasoning) {
    const id = `${messageId}:reasoning`;
    await observe({ type: "reasoning-start", id });
    await observe({ type: "reasoning-delta", id, delta: turn.reasoning });
    await observe({ type: "reasoning-end", id });
  }
  if (turn.text) {
    const id = `${messageId}:text`;
    await observe({ type: "text-start", id, messageId });
    await observe({ type: "text-delta", id, messageId, delta: turn.text });
    await observe({ type: "text-end", id, messageId });
  }
  for (const call of primordialArrayValues(turn.toolCalls ?? [])) {
    await scope.admitTool?.(call.toolCallId, call.toolName, call.input);
    await observe({
      type: "tool-input-start",
      toolCallId: call.toolCallId,
      toolName: call.toolName,
    });
    await observe({
      type: "tool-input-available",
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: call.input,
    });
  }
  await observeGeneratedAgentTurnFinish(turn);
}

/** Observe only the generated turn finish for a message whose content was admitted earlier. */
export async function observeGeneratedAgentTurnFinish(
  turn: Pick<RuntimeGenerateTextResult, "finishReason" | "usage"> & {
    object?: unknown;
    objectEncoding?: "snapshot";
  },
): Promise<void> {
  const scope: Scope | undefined = apply(getStore, scopes, []);
  if (!scope?.active || !scope.observe) return;
  if (
    turn.finishReason === undefined && turn.usage === undefined && !objectHasOwn(turn, "object")
  ) {
    return;
  }
  await scope.observe({
    type: "message-finish",
    ...(turn.finishReason !== undefined ? { finishReason: turn.finishReason } : {}),
    ...(turn.usage !== undefined ? { totalUsage: turn.usage } : {}),
    ...(objectHasOwn(turn, "object")
      ? {
        object: turn.object,
        ...(objectHasOwn(turn, "objectEncoding") && turn.objectEncoding === "snapshot"
          ? { objectEncoding: "snapshot" as const }
          : {}),
      }
      : {}),
  });
}

/** Observe only committed tool outcomes, never credentials or provider metadata. */
export async function observeGeneratedAgentMessage(message: Message): Promise<void> {
  const scope: Scope | undefined = apply(getStore, scopes, []);
  if (!scope?.active || !scope.observe || message.role !== "tool") return;
  for (const part of primordialArrayValues(message.parts)) {
    if (part.type === "tool-result" && "result" in part) {
      await scope.observe({
        type: "tool-output-available",
        toolCallId: part.toolCallId,
        output: part.result,
      });
    }
  }
}

/** Bind streamed local delegation to the accepted provider tool turn before executing it. */
export async function observeAdmittedAgentToolCalls(message: Message): Promise<void> {
  const scope: Scope | undefined = apply(getStore, scopes, []);
  if (!scope?.active || !scope.observe || message.role !== "assistant") return;
  for (const part of primordialArrayValues(message.parts)) {
    if ("toolCallId" in part && "toolName" in part && "args" in part) {
      await scope.admitTool?.(part.toolCallId, part.toolName, part.args);
    }
  }
}
