import type { ChatDynamicToolPart, ChatMessagePart, ChatToolPart } from "#veryfront/agent/react";

type ToolPart = ChatToolPart | ChatDynamicToolPart;

/** The public details carried by an approval lifecycle event. */
export interface ToolApproval {
  id: string;
  toolCallId: string;
  title: string;
  status: "open" | "submitted" | "cancelled" | "expired";
  expiresAt?: string;
  decision?: "approved" | "denied";
  /**
   * Where the local chat posts this call's decision, set only under `veryfront dev`, where the developer
   * approves their own calls. Cloud approvals are decided in the Inbox.
   */
  devDecisionUrl?: string;
}

/** The only place a dev decision may go: the dev server's own approval route on this origin. */
const DEV_DECISION_URL = /^\/_veryfront\/dev\/tool-approvals\/[0-9a-f-]{36}$/i;

type ApprovalToolPart = ToolPart & { approvalRequest?: ToolApproval };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Read only approval decision forms; ordinary input forms keep their own UI. */
function readApproval(data: unknown): ToolApproval | undefined {
  const request = record(record(data)?.inputRequest);
  if (
    !request || typeof request.id !== "string" || typeof request.toolCallId !== "string" ||
    typeof request.title !== "string" || request.kind !== "form" ||
    !["open", "submitted", "cancelled", "expired"].includes(String(request.status))
  ) return;
  const fields = request.fields;
  if (
    !Array.isArray(fields) || !fields.some((value) => {
      const field = record(value);
      return field?.name === "decision" && field.type === "radio" &&
        Array.isArray(field.options) &&
        ["approve", "deny"].every((option) =>
          (field.options as unknown[]).some((item) => record(item)?.value === option)
        );
    })
  ) return;
  const metadata = record(request.metadata);
  const decision = metadata?.decision;
  const devDecisionUrl = metadata?.dev_decision_url;
  return {
    id: request.id,
    toolCallId: request.toolCallId,
    title: request.title,
    status: request.status as ToolApproval["status"],
    ...(typeof request.expiresAt === "string" ? { expiresAt: request.expiresAt } : {}),
    ...(decision === "approved" || decision === "denied" ? { decision } : {}),
    ...(request.status === "open" && typeof devDecisionUrl === "string" &&
        DEV_DECISION_URL.test(devDecisionUrl)
      ? { devDecisionUrl }
      : {}),
  };
}

/** Find the latest lifecycle event for this call without exposing responder details. */
export function getToolApproval(
  tool: ToolPart,
  parts: readonly ChatMessagePart[] = [],
): ToolApproval | undefined {
  let approval = (tool as ApprovalToolPart).approvalRequest;
  for (const part of parts) {
    if (part.type !== "data-veryfront.input_request.lifecycle" || !("data" in part)) continue;
    const next = readApproval(part.data);
    if (next?.toolCallId === tool.toolCallId) approval = next;
  }
  return approval;
}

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
