import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { AgentRunEventSink } from "./model-call-context.ts";
import { getActiveRunEventSinks } from "./run-event-sink-context.ts";

/**
 * Writes tool-call events for calls that workflow or task code makes itself
 * (not an agent's tool calls, which its own stream records) onto the run.
 */
export type CodeToolCallEventWriter = (events: Record<string, unknown>[]) => Promise<void>;

const writers = createPrivateWeakStore<AgentRunEventSink, CodeToolCallEventWriter>();

/** Give a run's mandatory sink the writer its code's tool calls are recorded with. */
export function bindCodeToolCallEventWriter(
  sink: AgentRunEventSink,
  write: CodeToolCallEventWriter,
): void {
  writers.set(sink, write);
}

/** The writer of the run the current code executes in, if that run records tool calls. */
export function getActiveCodeToolCallEventWriter(): CodeToolCallEventWriter | undefined {
  const mandatory = getActiveRunEventSinks().mandatory;
  return mandatory ? writers.get(mandatory) : undefined;
}
