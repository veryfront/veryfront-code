import type { AgentRunEventSink } from "#veryfront/runtime/model-call-context.ts";
import { getActiveRunEventSinks } from "#veryfront/runtime/run-event-sink-context.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";

/** Writes one event that is not an agent run event to the advisory lane of a run. */
export type ProjectRunStepEventWrite = (event: Record<string, unknown>) => Promise<void>;

const projectRunStepEventWriters = createPrivateWeakStore<
  AgentRunEventSink,
  ProjectRunStepEventWrite
>();

/** Binds the advisory step event writer of the run whose mandatory sink is `sink`. */
export function bindProjectRunStepEventWriter(
  sink: AgentRunEventSink,
  write: ProjectRunStepEventWrite,
): void {
  projectRunStepEventWriters.set(sink, write);
}

/** The step event writer of the run in the active sink context, if any. */
export function readActiveProjectRunStepEventWriter(): ProjectRunStepEventWrite | undefined {
  const mandatory = getActiveRunEventSinks().mandatory;
  return mandatory ? projectRunStepEventWriters.get(mandatory) : undefined;
}
