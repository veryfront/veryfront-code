import type { ConversationRunChunkMirror } from "#veryfront/agent/conversation/run-chunk-mirror.ts";
import {
  createDurableRunEventSink,
  DurableRunEventPersistenceError,
} from "#veryfront/agent/hosted/durable-run-event-sink.ts";
import {
  getActiveRunEventSinks,
  runWithMandatoryRunEventSink,
} from "#veryfront/runtime/run-event-sink-context.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationWriterCapability,
  revokeRuntimeObservationWriterCapability,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import { withLocalChildExecution } from "#veryfront/agent/composition/local-child-execution.ts";
import { createProjectRunObserver } from "./observation-events.ts";
import {
  type AgentRunEventSink,
  createTimedAgentRunEventSink,
} from "#veryfront/runtime/model-call-context.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import type { RunEventAppend } from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { bindCodeToolCallEventWriter } from "#veryfront/runtime/code-tool-call-writer.ts";
import { normalizeConversationRunEvents } from "#veryfront/agent/conversation/run-event-normalization.ts";
import { primordialArrayValues } from "#veryfront/platform/compat/primordials/array.ts";
import type { TaskExecutionLifecycle } from "#veryfront/task/run-definition.ts";
import { readProjectExecutionParent } from "../project-run-parent.ts";
import type { ProjectRunExecuteRequest } from "./contract.ts";
import { isRecord } from "./execute-request.ts";
import type { KnowledgeRuntimeProgressBridge } from "./event-logger.ts";
import { createKnowledgeProgressWriter } from "./knowledge-progress.ts";
import {
  createDirectRunEventAppend,
  requireProjectRunObservationParent,
} from "./observation-request.ts";
import { bindProjectRunStepEventWriter } from "./step-event-writers.ts";

export interface ProjectRunObservationMirrorInput {
  stepName: "task" | "tool";
  projectId: string;
  runId: string;
  canonicalRunId: string;
  attemptId: string;
  send: RunEventAppend;
  abortSignal: AbortSignal;
  timeoutMs?: number;
}

export interface ProjectRunObservationMirror extends ConversationRunChunkMirror {
  appendExecutionEntry(): Promise<void>;
  appendTaskStep(started: boolean, success?: boolean): Promise<void>;
  appendAdvisoryEvent(event: Record<string, unknown>): Promise<void>;
}

const projectRunAdvisoryEventSinks = createPrivateWeakStore<AgentRunEventSink, AgentRunEventSink>();

export function createKnowledgeRuntimeProgressBridge(): KnowledgeRuntimeProgressBridge | undefined {
  const mandatory = getActiveRunEventSinks().mandatory;
  if (!mandatory) return undefined;
  // Progress is advisory: the host's advisory lane reports only failures that end
  // the run's writer authority. A sink without that lane keeps every failure fatal.
  const sink = projectRunAdvisoryEventSinks.get(mandatory) ?? mandatory;
  return createKnowledgeProgressWriter(sink);
}

export function readRuntimeOwnershipEventAuthorityCanonicalRunId(
  request: ProjectRunExecuteRequest,
  eventToken: string | undefined,
): string | undefined {
  if (eventToken === undefined) return undefined;
  try {
    return readProjectExecutionParent(
      eventToken,
      request.runId,
      request.projectId,
    ).canonicalRunId;
  } catch {
    return undefined;
  }
}

export function shouldObserveProjectRunRuntime(request: ProjectRunExecuteRequest): boolean {
  if (request.kind === "workflow") return true;
  switch (request.target) {
    case "task:eval":
    case "task:release-asset-build":
    case "task:dependency-artifact-build":
    case "task:style-artifact-build":
      return false;
    default:
      return true;
  }
}

export async function withProjectRunRuntimeObservations<T>(
  input: {
    createMirror: (input: ProjectRunObservationMirrorInput) => ProjectRunObservationMirror;
    request: ProjectRunExecuteRequest;
    abortSignal: AbortSignal;
    eventToken: string | undefined;
    hostAppend: RunEventAppend | undefined;
    entry?: "runtime_ownership_index_probe";
    operation: (lifecycle?: TaskExecutionLifecycle) => Promise<T>;
  },
): Promise<T> {
  const parent = requireProjectRunObservationParent(input.request, input.eventToken);

  const mirror = input.createMirror({
    stepName: input.request.kind === "tool" ? "tool" : "task",
    projectId: input.request.projectId,
    runId: input.request.runId,
    canonicalRunId: parent.canonicalRunId,
    attemptId: parent.attemptId,
    send: input.hostAppend ?? createDirectRunEventAppend(parent.canonicalRunId, parent.eventToken),
    abortSignal: input.abortSignal,
  });

  const runtimeObservationWriterCapability = createRuntimeObservationWriterCapability({
    scope: {
      runId: input.request.runId,
      canonicalRunId: parent.canonicalRunId,
      projectId: input.request.projectId,
    },
    assertActive: () => {
      if (mirror.getSnapshot().disabled) {
        throw new DurableRunEventPersistenceError(
          "Project run observation sink is no longer active",
        );
      }
    },
  });
  const sink = createDurableRunEventSink({
    mirror,
    abortSignal: input.abortSignal,
  });
  bindRuntimeObservationWriterCapability(sink, runtimeObservationWriterCapability);
  // Progress-style events share the run's writer but must not take the mandatory
  // lane down with them when one write is lost. The advisory lane is ordered on the
  // mirror's queue only, not on the mandatory sink's persistence tail, so it suits
  // work that emits no mandatory-sink events of its own while it reports progress.
  projectRunAdvisoryEventSinks.set(
    sink,
    createTimedAgentRunEventSink((event) => mirror.appendAdvisoryEvent({ ...event })),
  );
  bindProjectRunStepEventWriter(sink, (event) => mirror.appendAdvisoryEvent(event));
  // Integration calls made by workflow or task code go on the advisory lane too,
  // bounded like an agent's tool events so an oversized result cannot be refused.
  bindCodeToolCallEventWriter(sink, async (events) => {
    for (const event of primordialArrayValues(normalizeConversationRunEvents(events as never))) {
      await mirror.appendAdvisoryEvent(event);
    }
  });
  const createObserver = () => createProjectRunObserver(mirror);

  try {
    // This host boundary observes entry into the runtime, before project code runs.
    // The API binds the accepted source occurrence to the current signed attempt.
    if (input.entry === "runtime_ownership_index_probe") {
      // Establish the signed attempt's cursor without claiming project execution.
      await mirror.appendEvents([{
        type: "RUNTIME_EVENT_RECORDED",
        runtime: "veryfront",
        kind: "runtime_ownership_index_probe_started",
        value: { runId: input.request.runId },
      }]);
      await mirror.flush({ abortSignal: input.abortSignal, throwOnTimeoutRetry: true });
    } else {
      await mirror.appendExecutionEntry();
    }
    const executeChild: Parameters<typeof withLocalChildExecution>[0] = (invocation) =>
      withLocalChildExecution(
        executeChild,
        () => invocation.execute({ onEvent: createObserver() }),
        undefined,
        undefined,
        createObserver,
      );
    const result = await runWithMandatoryRunEventSink(
      sink,
      () =>
        withLocalChildExecution(
          executeChild,
          () =>
            input.operation({
              started: async () => {
                await mirror.flush({ abortSignal: input.abortSignal, throwOnTimeoutRetry: true });
                await mirror.appendTaskStep(true);
              },
              finished: async (success) => {
                await mirror.flush({ abortSignal: input.abortSignal, throwOnTimeoutRetry: true });
                await mirror.appendTaskStep(false, success);
              },
            }),
          undefined,
          undefined,
          createObserver,
        ),
    );
    const snapshot = await mirror.flush({
      abortSignal: input.abortSignal,
      throwOnTimeoutRetry: true,
    });
    const failedExecution = isRecord(result) && result.success === false;
    if (snapshot.disabled && !failedExecution) {
      throw new DurableRunEventPersistenceError("Project run observation sink is disabled");
    }
    return result;
  } catch (error) {
    const snapshot = mirror.getSnapshot();
    if (!snapshot.disabled || snapshot.pendingEventCount > 0 || snapshot.inFlight) {
      await mirror.flush({
        abortSignal: input.abortSignal,
        throwOnTimeoutRetry: true,
      });
    }
    throw error;
  } finally {
    revokeRuntimeObservationWriterCapability(runtimeObservationWriterCapability);
    mirror.dispose();
  }
}
