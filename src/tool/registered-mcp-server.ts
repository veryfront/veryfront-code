import { getCurrentToolCallOccurrenceIdentity } from "#veryfront/runtime/tool-call-occurrence.ts";
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { isSamePlatformToolName } from "./platform-tool-renames.ts";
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
// The API verifies the stored decision and arguments, and any registration, before consuming it.
// A call made inside the approved tool carries it only when both have the same name, and then
// the arguments must still be the approved ones.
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

type RegisteredToolCall = { tool_call_id: string; occurrence_id: string };

// The executor channel copies correlation data. It cannot transfer the dispatch
// object or grant a writer receipt. Keep the copy local to this broker call.
const brokerCall = createPrivateAsyncLocalStorage<{ name: string; call: RegisteredToolCall }>();

export function withRegisteredToolCall<T>(
  name: string,
  call: RegisteredToolCall,
  execute: () => T,
): T {
  return brokerCall.run({ name, call }, execute);
}

export function registeredToolCall(name: string): RegisteredToolCall | undefined {
  const dispatch = getCurrentToolCallOccurrenceIdentity();
  if (dispatch) {
    const approval = approvals.get(dispatch);
    return approval && isSamePlatformToolName(approval.name, name)
      ? { tool_call_id: approval.toolCallId, occurrence_id: approval.occurrenceId }
      : undefined;
  }
  const broker = brokerCall.getStore();
  return broker && isSamePlatformToolName(broker.name, name) ? broker.call : undefined;
}

export type EnclosingToolCall = RegisteredToolCall & { tool_name: string };

/**
 * The approved call of the tool that is now calling `name`. The approval was asked under that tool's own name, so the
 * name goes along. Undefined for the approved call itself, and inside a call that nobody approved.
 */
export function enclosingToolCall(name: string): EnclosingToolCall | undefined {
  const dispatch = getCurrentToolCallOccurrenceIdentity();
  if (dispatch) {
    const approval = approvals.get(dispatch);
    return approval && !isSamePlatformToolName(approval.name, name)
      ? {
        tool_name: approval.name,
        tool_call_id: approval.toolCallId,
        occurrence_id: approval.occurrenceId,
      }
      : undefined;
  }
  const broker = brokerCall.getStore();
  return broker && !isSamePlatformToolName(broker.name, name)
    ? { tool_name: broker.name, ...broker.call }
    : undefined;
}
