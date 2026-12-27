import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import { createPrivateAsyncLocalStorage } from "#veryfront/security/private-async-context.ts";
import {
  bindToolCallStartOccurrence,
  getToolCallOccurrence,
  type ToolCallOccurrenceCall,
} from "./tool-call-occurrence-carrier.ts";
export {
  bindToolCallStartOccurrence,
  getToolCallOccurrence,
  retainToolCallOccurrence,
} from "./tool-call-occurrence-carrier.ts";

// Capture before project modules load: application hooks cannot choose approval identities.
const randomUUID = crypto.randomUUID.bind(crypto);

const enabled = createPrivateAsyncLocalStorage<true>();
const dispatch = createPrivateAsyncLocalStorage<
  Readonly<{ occurrenceId: string; toolCallId: string }>
>();

const invocation = createPrivateAsyncLocalStorage<Readonly<{ id: string; toolCallId: string }>>();

/** Internal hosted streaming opt-in. No application context can enable admissions. */
export function runWithToolCallOccurrences<T>(operation: () => T): T {
  return enabled.run(true, operation);
}

export function isToolCallOccurrenceScopeEnabled(): boolean {
  return enabled.getStore() === true;
}

export function introduceToolCallOccurrence(call: ToolCallOccurrenceCall): string | undefined {
  if (!enabled.getStore()) return undefined;
  const existing = getToolCallOccurrence(call);
  if (existing) return existing;
  const occurrenceId = randomUUID();
  bindToolCallStartOccurrence(call, occurrenceId);
  return occurrenceId;
}

/** Internal correlation survives wrappers without entering enumerable application context. */
export function runWithToolCallOccurrenceDispatch<T>(
  call: { id: string },
  operation: () => T,
): T {
  const occurrenceId = getToolCallOccurrence(call);
  const dispatched = () =>
    occurrenceId
      ? dispatch.run(Object.freeze({ occurrenceId, toolCallId: call.id }), operation)
      : operation();
  return enabled.getStore()
    ? invocation.run(
      Object.freeze({ id: occurrenceId ?? randomUUID(), toolCallId: call.id }),
      dispatched,
    )
    : dispatched();
}

/**
 * Tells the running call apart from every other call of its run: its occurrence, or an identity of
 * this dispatch alone when it has none, as a call resumed from an earlier runtime may. Undefined
 * when the running call is not the one named by `toolCallId`.
 */
export function getCurrentToolCallInvocation(toolCallId: string | undefined): string | undefined {
  const current = invocation.getStore();
  return toolCallId === undefined || current?.toolCallId === toolCallId ? current?.id : undefined;
}

type ToolCallContext = { toolCallId?: string };
const approvedInvocations = createPrivateWeakStore<ToolCallContext, string | null>();

/** Record on the explicit context of an approved call which dispatch it was approved in. */
export function recordApprovedToolCall(context: ToolCallContext): void {
  if (!enabled.getStore()) return;
  approvedInvocations.set(context, getCurrentToolCallInvocation(context.toolCallId) ?? null);
}

/** Whether the call of `context` was approved in another dispatch than the running one. */
export function wasApprovedInAnotherDispatch(context: ToolCallContext): boolean {
  const approvedIn = approvedInvocations.get(context);
  return approvedIn !== undefined &&
    approvedIn !== getCurrentToolCallInvocation(context.toolCallId);
}

const resumedDispatch = createPrivateAsyncLocalStorage<
  Readonly<{ toolCallId: string; occurrenceId: string | undefined }>
>();

/**
 * The runtime's explicit resume of a call the platform parked. Its new occurrence cannot match the one an earlier
 * runtime asked approval under, so only this dispatch lets the approval gate adopt that call's decided request.
 */
export function runWithResumedToolCallDispatch<T>(call: { id: string }, operation: () => T): T {
  return resumedDispatch.run(
    Object.freeze({ toolCallId: call.id, occurrenceId: getToolCallOccurrence(call) }),
    () => runWithToolCallOccurrenceDispatch(call, operation),
  );
}

/** Whether the current dispatch is the explicit resume of this call, not a call nested inside it. */
export function isResumedToolCallDispatch(toolCallId: string): boolean {
  const resumed = resumedDispatch.getStore();
  if (!resumed || resumed.toolCallId !== toolCallId) return false;
  const current = dispatch.getStore();
  if (resumed.occurrenceId !== undefined) return current?.occurrenceId === resumed.occurrenceId;
  return current === undefined || current.toolCallId === toolCallId;
}

export function getCurrentToolCallOccurrence(): string | undefined {
  return dispatch.getStore()?.occurrenceId;
}

export function getCurrentToolCallOccurrenceIdentity():
  | Readonly<{ occurrenceId: string; toolCallId: string }>
  | undefined {
  return dispatch.getStore();
}
