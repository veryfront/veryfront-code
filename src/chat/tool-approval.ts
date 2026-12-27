/**
 * Reads a tool call's approval from the input request events a gated call announces on its stream.
 */
import type {
  ChatDynamicToolPart,
  ChatMessagePart,
  ChatStreamEvent,
  ChatToolPart,
} from "./protocol.ts";

const LIFECYCLE_PART = "data-veryfront.input_request.lifecycle";

type ToolPart = ChatToolPart | ChatDynamicToolPart;

/** What a chat may show about the approval a tool call waits for, or got. */
export interface ChatToolApproval {
  /** The approval request. */
  id: string;
  /** The tool call that waits for it. */
  toolCallId: string;
  /** The line the approver reads. */
  title: string;
  /** `submitted` once someone decided; see `decision`. */
  status: "open" | "submitted" | "cancelled" | "expired";
  expiresAt?: string;
  decision?: "approved" | "denied";
}

/** @internal What the built-in chat also reads. */
export interface BuiltInToolApproval extends ChatToolApproval {
  /**
   * Where the local chat posts this call's decision, set only under `veryfront dev`, where the developer
   * approves their own calls. Cloud approvals are decided in the Inbox.
   */
  devDecisionUrl?: string;
}

/** The only place a dev decision may go: the dev server's own approval route on this origin. */
const DEV_DECISION_URL = /^\/_veryfront\/dev\/tool-approvals\/[0-9a-f-]{36}$/i;

type ApprovalToolPart = ToolPart & { approvalRequest?: BuiltInToolApproval };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Read only approval decision forms; ordinary input forms keep their own UI. */
function readApproval(data: unknown): BuiltInToolApproval | undefined {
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
    status: request.status as ChatToolApproval["status"],
    ...(typeof request.expiresAt === "string" ? { expiresAt: request.expiresAt } : {}),
    ...(decision === "approved" || decision === "denied" ? { decision } : {}),
    ...(request.status === "open" && typeof devDecisionUrl === "string" &&
        DEV_DECISION_URL.test(devDecisionUrl)
      ? { devDecisionUrl }
      : {}),
  };
}

/** @internal The latest approval for a call, with what only the built-in chat may use. */
export function readToolApproval(
  tool: ToolPart,
  parts: readonly ChatMessagePart[] = [],
): BuiltInToolApproval | undefined {
  let approval = (tool as ApprovalToolPart).approvalRequest;
  for (const part of parts) {
    if (part.type !== LIFECYCLE_PART || !("data" in part)) continue;
    const next = readApproval(part.data);
    if (next?.toolCallId === tool.toolCallId) approval = next;
  }
  return approval;
}

/**
 * The approval a tool call waits for, or how it settled, from the parts of the message that carries
 * the call. Undefined for a call that asked nobody. It never says who decided.
 */
export function getToolApproval(
  tool: ToolPart,
  parts: readonly ChatMessagePart[] = [],
): ChatToolApproval | undefined {
  const approval = readToolApproval(tool, parts);
  if (!approval) return undefined;
  const { devDecisionUrl: _devDecisionUrl, ...publicApproval } = approval;
  return publicApproval;
}

/**
 * @internal The approval event a lifecycle update stands for: `tool-approval-request` while the call
 * waits, `tool-approval-response` once it settled. Undefined for any other form, and for a settled
 * request that does not say what was decided.
 */
export function toolApprovalStreamEvent(
  data: unknown,
):
  | Extract<ChatStreamEvent, { type: "tool-approval-request" | "tool-approval-response" }>
  | undefined {
  const approval = readApproval(data);
  if (!approval) return undefined;
  const call = { approvalId: approval.id, toolCallId: approval.toolCallId };
  if (approval.status === "open") return { type: "tool-approval-request", ...call };
  const outcome = approval.status === "submitted" ? approval.decision : approval.status;
  return outcome === undefined ? undefined : { type: "tool-approval-response", ...call, outcome };
}
