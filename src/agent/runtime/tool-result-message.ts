import type { Message } from "../types.ts";
import type { ToolDefinition } from "#veryfront/tool";
import { createToolResultMessage, isToolResultPart } from "./tool-result-continuation.ts";
import {
  hasTrustedPlatformPolicyToolDefinition,
  markTrustedPlatformPolicyToolResultPart,
} from "./skill-policy-enforcement.ts";

export function createPolicyAwareToolResultMessage(
  toolCallId: string,
  toolName: string,
  result: unknown,
  toolDefinition?: ToolDefinition,
  providerExecuted = false,
  trustedPlatformPolicyResult = false,
): Message {
  const message = createToolResultMessage(toolCallId, toolName, result, providerExecuted);
  const part = message.parts[0];
  if (
    trustedPlatformPolicyResult &&
    part !== undefined && isToolResultPart(part) &&
    hasTrustedPlatformPolicyToolDefinition(toolDefinition)
  ) {
    markTrustedPlatformPolicyToolResultPart(part);
  }
  return message;
}
