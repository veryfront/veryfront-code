import { getCurrentToolCallOccurrenceIdentity } from "#veryfront/runtime/tool-call-occurrence.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { ToolDefinition } from "./types.ts";

const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const isArray = Array.isArray;
const regExpTest = RegExp.prototype.test;
const apply = Reflect.apply;
const registrationId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Read an own data property; an accessor is never read, it fails the metadata. */
function ownData(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  const descriptor = getOwnPropertyDescriptor(value, key);
  if (descriptor && !("value" in descriptor)) {
    throw new TypeError("Invalid registered MCP server approval metadata");
  }
  return descriptor?.value;
}

/** Snapshot the registered server identity and approval requirement from discovery. */
export function readRegisteredMcpServer(value: unknown): ToolDefinition["registeredMcpServer"] {
  if (typeof value !== "object" || value === null || isArray(value)) return undefined;
  const metadata = ownData(value, "registeredMcpServer");
  if (metadata === undefined) return undefined;
  if (typeof metadata !== "object" || metadata === null || isArray(metadata)) {
    throw new TypeError("Invalid registered MCP server approval metadata");
  }
  const id = ownData(metadata, "id");
  const approvalRequired = ownData(metadata, "approvalRequired");
  if (
    typeof id !== "string" ||
    !apply(regExpTest, registrationId, [id]) ||
    typeof approvalRequired !== "boolean"
  ) {
    throw new TypeError("Invalid registered MCP server approval metadata");
  }
  return { id, approvalRequired };
}

// Only the dispatch that waited on this request can carry its correlation to the API.
// The API verifies the stored decision, registration and arguments before consuming it.
const approvals = createPrivateWeakStore<
  object,
  { name: string; toolCallId: string; occurrenceId: string }
>();

export function rememberRegisteredToolApproval(
  name: string,
  toolCallId: string,
  occurrenceId: string,
): void {
  const dispatch = getCurrentToolCallOccurrenceIdentity();
  if (dispatch) approvals.set(dispatch, { name, toolCallId, occurrenceId });
}

export function registeredToolCall(name: string) {
  const dispatch = getCurrentToolCallOccurrenceIdentity();
  const approval = dispatch && approvals.get(dispatch);
  return approval?.name === name
    ? { tool_call_id: approval.toolCallId, occurrence_id: approval.occurrenceId }
    : undefined;
}
