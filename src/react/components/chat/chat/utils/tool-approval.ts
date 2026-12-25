import type { ChatDynamicToolPart, ChatMessagePart, ChatToolPart } from "#veryfront/agent/react";
import {
  type BuiltInToolApproval,
  readToolApproval as getToolApproval,
} from "#veryfront/chat/tool-approval.ts";

export { getToolApproval };

type ToolPart = ChatToolPart | ChatDynamicToolPart;
type ApprovalToolPart = ToolPart & { approvalRequest?: BuiltInToolApproval };

/** Carry lifecycle details with tool groups so approval cards never collapse into a run. */
export function withToolApprovals(parts: ChatMessagePart[]): ChatMessagePart[] {
  return parts.map((part) => {
    if (
      part.type !== "dynamic-tool" &&
      !(part.type.startsWith("tool-") && part.type !== "tool-result")
    ) return part;
    const tool = part as ToolPart;
    const approvalRequest = getToolApproval(tool, parts);
    return approvalRequest ? { ...tool, approvalRequest } as ApprovalToolPart : part;
  });
}
