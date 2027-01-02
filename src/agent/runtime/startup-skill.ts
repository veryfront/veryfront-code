import type { Message, ToolCall } from "../types.ts";
import type { ToolDefinition } from "#veryfront/tool";
import { CONFIG_INVALID } from "#veryfront/errors";
import { filterPrivateArray, pushPrivateArray } from "#veryfront/security/private-array.ts";
import { runWithToolCallOccurrenceDispatch } from "#veryfront/runtime/tool-call-occurrence.ts";
import {
  prepareFrameworkSkillBootstrap,
  runWithFrameworkSkillBootstrap,
} from "#veryfront/skill/loader-provenance.ts";
import type { AgentLoopSkillState } from "./agent-loop-skill-state.ts";
import { type AdmittedToolTurn, snapshotAdmittedToolTurn } from "./tool-execution-trace.ts";
import {
  hasTrustedPlatformPolicyToolDefinition,
  isLoadSkillToolName,
} from "./skill-policy-enforcement.ts";
import {
  resolveRuntimeSkillBootstrapId,
  validateRuntimeSkillBootstrapResult,
} from "./skill-bootstrap.ts";
import { generateMessageId } from "./sse-utils.ts";
import { createToolErrorMessage } from "./tool-result-continuation.ts";
import { createPolicyAwareToolResultMessage } from "./tool-result-message.ts";

/**
 * Load the authored startup skill through the trusted framework loader before
 * the first model call. The call and its result are recorded like a normal
 * load so the active skill policy and history stay consistent.
 */
export async function executeStartupSkill(input: {
  agentId: string;
  skillId: string;
  authorized: readonly ToolDefinition[];
  messages: Message[];
  persistMessage: (message: Message) => Promise<void>;
  skillState: AgentLoopSkillState;
  toolCalls: ToolCall[];
  onToolCall?: (toolCall: ToolCall) => void;
  resolveLoader: (toolName: string) => unknown;
  recoveryStart?: (call: ToolCall) => Promise<void>;
  recoveryResult?: (call: ToolCall) => Promise<void>;
  execute: (
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    admittedTurn: AdmittedToolTurn,
  ) => Promise<unknown>;
}): Promise<void> {
  const definition = filterPrivateArray(
    input.authorized,
    (entry) => isLoadSkillToolName(entry.name) && hasTrustedPlatformPolicyToolDefinition(entry),
  )[0];
  const loader = definition ? input.resolveLoader(definition.name) : undefined;
  // Both loader shapes accept the canonical ID, while the runtime loader only
  // authorizes canonical IDs, so execution and validation use the same one.
  const skillId = resolveRuntimeSkillBootstrapId(input.skillId, input.agentId);
  const args = definition ? prepareFrameworkSkillBootstrap(loader, skillId) : undefined;
  if (!definition || !args) {
    throw CONFIG_INVALID.create({
      detail: "bootstrapSkill requires an authorized framework skill loader",
    });
  }
  const toolCallId = `bootstrap_skill_${crypto.randomUUID()}`;
  const message: Message = {
    id: generateMessageId(),
    role: "assistant",
    parts: [{
      type: `tool-${definition.name}`,
      toolCallId,
      toolName: definition.name,
      args,
    }],
  };
  const admittedTurn = snapshotAdmittedToolTurn(message, input.messages.length);
  pushPrivateArray(input.messages, message);
  await input.persistMessage(message);
  const toolCall: ToolCall = { id: toolCallId, name: definition.name, args, status: "executing" };
  pushPrivateArray(input.toolCalls, toolCall);
  const startTime = Date.now();
  let result: unknown;
  try {
    // An observer failure settles the persisted call like an execution failure.
    input.onToolCall?.(toolCall);
    if (input.recoveryStart) await input.recoveryStart(toolCall);
    result = await runWithToolCallOccurrenceDispatch(toolCall, () =>
      runWithFrameworkSkillBootstrap(
        loader,
        () => input.execute(definition.name, toolCallId, args, admittedTurn),
      ));
    validateRuntimeSkillBootstrapResult(result, skillId);
  } catch (error) {
    toolCall.status = "error";
    toolCall.error = "Startup skill preparation failed";
    toolCall.executionTime = Date.now() - startTime;
    const failed = createToolErrorMessage(toolCallId, definition.name, toolCall.error);
    pushPrivateArray(input.messages, failed);
    await input.persistMessage(failed);
    if (input.recoveryResult) await input.recoveryResult(toolCall);
    throw error;
  }
  toolCall.status = "completed";
  toolCall.result = result;
  toolCall.executionTime = Date.now() - startTime;
  const resultMessage = createPolicyAwareToolResultMessage(
    toolCallId,
    definition.name,
    result,
    definition,
    false,
    true,
  );
  pushPrivateArray(input.messages, resultMessage);
  await input.persistMessage(resultMessage);
  input.skillState.applySuccessfulResult(result);
  if (input.recoveryResult) await input.recoveryResult(toolCall);
}
