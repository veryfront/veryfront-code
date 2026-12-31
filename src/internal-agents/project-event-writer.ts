import type { AgentRunRuntimeContext } from "#veryfront/agent/runtime/run-runtime-context.ts";
import type { AgentRunModelCallCaptureReceipt } from "#veryfront/runtime/model-call-capture-receipt.ts";
import { createConversationRunMirror } from "#veryfront/agent/conversation/run-mirror.ts";
import { createConversationRunEventQueueController } from "#veryfront/agent/conversation/durable.ts";
import {
  bindHostedToolCallAdmissionWriter,
  createHostedRunEventWriterCapability,
} from "#veryfront/agent/hosted/child-run-event-writer-token.ts";
import {
  type AdmitExecutorToolCall,
  bindToolCallAdmissionOwner,
  runWithToolCallAdmissionReceipt,
} from "#veryfront/runtime/tool-call-admission-dispatch.ts";
import { getCurrentToolCallOccurrenceIdentity } from "#veryfront/runtime/tool-call-occurrence.ts";
import type { RecoveryToolExecutionPolicy } from "#veryfront/runtime/execution-ownership-guard.ts";
import type { AgentRunToolCallAdmissionReceipt } from "#veryfront/runtime/tool-call-admission-receipt.ts";
import { coerceWireEvent } from "#veryfront/agent/ag-ui/sse-parser.ts";
import type { ConversationRunEvent } from "#veryfront/agent/conversation/run-events.ts";
import type { AgentRunEvent, AgentRunEventSink } from "#veryfront/runtime/model-call-context.ts";
import {
  bindRuntimeObservationWriterCapability,
  createRuntimeObservationWriterCapability,
  revokeRuntimeObservationWriterCapability,
} from "#veryfront/runtime/runtime-observation-carrier.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import { createPrivateWeakStore } from "#veryfront/security/private-weak-store.ts";
import {
  chainPrivatePromise,
  createPrivateDeferred,
  resolvePrivatePromise,
} from "#veryfront/security/private-promise.ts";
import { privateTextToLowerCase } from "#veryfront/security/private-text.ts";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
export { getProjectEventPersistenceSchema } from "#veryfront/agent/hosted/event-persistence-contract.ts";
import type { RuntimeRunAgentInput } from "./schema.ts";

const randomUUID = crypto.randomUUID.bind(crypto);
const ObjectFreeze = Object.freeze;
const Apply = Reflect.apply;
const ThrowIfAborted = AbortSignal.prototype.throwIfAborted;
const AddEventListener = EventTarget.prototype.addEventListener;
const AbortReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")!.get!;
const IsAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
const AbortSignalTimeout = AbortSignal.timeout;
const AbortSignalAny = AbortSignal.any;
const checkSignal = (signal: AbortSignal) => Apply(ThrowIfAborted, signal, []);

/** Created only by authenticated ingress; the execution input carries no credential. */
export function createProjectEventWriter(input: {
  apiUrl: string;
  runId: string;
  canonicalRunId: string;
  projectId: string;
  threadId: string;
  token: string;
  leaseOnly?: boolean;
  latestEventId: number;
  latestExternalEventSequence: number;
}) {
  const canonicalRunId = privateTextToLowerCase(input.canonicalRunId);
  const fetch = createVeryfrontApiOriginBoundOutboundFetch(input.apiUrl);
  const capability = createHostedRunEventWriterCapability({
    apiUrl: input.apiUrl,
    runId: input.runId,
    canonicalRunId: input.canonicalRunId,
    runEventAppendToken: input.token,
    fetch,
  });
  const queue = createConversationRunEventQueueController({
    apiUrl: input.apiUrl,
    authToken: input.token,
    runId: input.runId,
    canonicalRunId: input.canonicalRunId,
    conversationId: input.threadId,
    maxEventsPerBatch: 24,
    latestEventId: input.latestEventId,
    latestExternalEventSequence: input.latestExternalEventSequence,
    fetch,
  });
  const mirror = createConversationRunMirror({
    queueController: queue,
    immediateFlushEventCount: 24,
    onStopped() {
      throw new Error("Project event append stopped");
    },
  });
  const admissions = createPrivateMap<
    string,
    ReturnType<typeof createPrivateDeferred<AgentRunToolCallAdmissionReceipt>>
  >();
  let active = true, closed = false, signal: AbortSignal | undefined;
  const assertActive = () => {
    if (!active || mirror.getSnapshot().disabled) throw new Error("Project event writer is closed");
    if (signal) checkSignal(signal);
  };
  const observationWriter = createRuntimeObservationWriterCapability({
    scope: {
      runId: input.runId,
      canonicalRunId: input.canonicalRunId,
      projectId: input.projectId,
    },
    assertActive,
  });
  const pending = (id: string) => {
    let p = admissions.get(id);
    if (!p) {
      p = createPrivateDeferred<AgentRunToolCallAdmissionReceipt>();
      void chainPrivatePromise(p.promise, () => {}, () => {});
      admissions.set(id, p);
    }
    return p;
  };
  const admit: AdmitExecutorToolCall = async (call, callSignal) => {
    assertActive();
    checkSignal(callSignal);
    const r = await pending(call.occurrenceId).promise;
    assertActive();
    checkSignal(callSignal);
    if (
      r.occurrenceId !== call.occurrenceId || r.toolCallId !== call.toolCallId ||
      privateTextToLowerCase(r.runId) !== canonicalRunId || r.projectId !== input.projectId
    ) throw new Error("Foreign project tool admission");
    return r;
  };
  bindHostedToolCallAdmissionWriter(admit, {
    capability,
    expectedRunId: input.runId,
    projectId: input.projectId,
  });
  bindToolCallAdmissionOwner(admit, {
    runId: input.runId,
    canonicalRunId: input.canonicalRunId,
    projectId: input.projectId,
  });
  const flush = async (deadline?: AbortSignal) => {
    if (closed) throw new Error("Project event writer is closed");
    if (!signal) throw new Error("Project writer lifetime is unbound");
    const aborted = Apply(IsAborted, signal, []) as boolean;
    let abortSignal = signal;
    if (deadline) {
      abortSignal = Apply(AbortSignalAny, AbortSignal, [[signal, deadline]]) as AbortSignal;
    } else if (aborted) {
      abortSignal = Apply(AbortSignalTimeout, AbortSignal, [30_000]) as AbortSignal;
    }
    const snapshot = await mirror.flush({
      abortSignal,
      waitForRetries: true,
      throwOnTimeoutRetry: deadline !== undefined,
    });
    if (!aborted) assertActive();
    if (snapshot.disabled || snapshot.pendingEventCount !== 0) {
      throw new Error("Project event append failed");
    }
  };
  const append = async (
    event: ConversationRunEvent,
    occurrenceId?: string,
    barrier = false,
  ) => {
    assertActive();
    mirror.enqueue(
      [event],
      occurrenceId ? { toolCallStarts: [{ occurrenceId, eventIndex: 0 }] } : undefined,
    );
    if (!occurrenceId && !barrier) return;
    try {
      await flush();
      if (occurrenceId) {
        const receipt = queue.takeToolCallAdmissionReceipt?.(occurrenceId);
        if (!receipt) throw new Error("Missing project tool admission");
        pending(occurrenceId).resolve(receipt);
      }
    } catch (error) {
      for (const p of admissions.values()) p.reject(error);
      throw error;
    }
  };
  const executeTool: RecoveryToolExecutionPolicy = async (_execution, operation) => {
    const call = getCurrentToolCallOccurrenceIdentity();
    if (!call) throw new Error("Project tool lacks its private occurrence");
    if (!signal) throw new Error("Project writer lifetime is unbound");
    return await runWithToolCallAdmissionReceipt(
      await admit(call, signal),
      assertActive,
      operation,
      admit,
    );
  };
  let entryAcknowledged = false;
  let persistenceTail = resolvePrivatePromise();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const current = chainPrivatePromise(persistenceTail, operation, operation);
    persistenceTail = chainPrivatePromise(current, () => {}, () => {});
    return current;
  };
  return ObjectFreeze({
    bindObservationSink(sink: AgentRunEventSink) {
      bindRuntimeObservationWriterCapability(sink, observationWriter);
    },
    bindSignal(value: AbortSignal) {
      if (signal) throw new Error("Project writer lifetime already bound");
      signal = value;
      const abort = () => {
        active = false;
        revokeRuntimeObservationWriterCapability(observationWriter);
        for (const p of admissions.values()) p.reject(Apply(AbortReason, value, []));
      };
      Apply(AddEventListener, value, ["abort", abort, { once: true }]);
      if (Apply(IsAborted, value, [])) abort();
    },
    executeTool,
    persistProjectEntry: input.leaseOnly ? undefined : (context: AgentRunRuntimeContext) => {
      return serialize(async () => {
        assertActive();
        if (entryAcknowledged || context.runId !== canonicalRunId) {
          throw new Error("Invalid project runtime entry");
        }
        const event = coerceWireEvent("RuntimeEventRecorded", {
          runtime: "veryfront",
          kind: "runtime_context",
          value: context,
        });
        mirror.enqueue([event as ConversationRunEvent], {
          runtimeObservations: [{
            eventIndex: 0,
            observation: { version: 1, kind: "execution_entry", occurrenceId: randomUUID() },
          }],
        });
        // Entry is a pre-response barrier. Never hold the request for the session lifetime.
        await flush(Apply(AbortSignalTimeout, AbortSignal, [30_000]) as AbortSignal);
        entryAcknowledged = true;
      });
    },
    flush: () => serialize(() => flush()),
    persistRunEvent(event: AgentRunEvent): Promise<AgentRunModelCallCaptureReceipt | undefined> {
      return serialize<AgentRunModelCallCaptureReceipt | undefined>(async () => {
        if (
          event.type === "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED" && "kind" in event &&
          event.kind === "embedding"
        ) await flush();
        await append(event, undefined, true);
        const id = "modelCallId" in event ? event.modelCallId : undefined;
        return typeof id === "string" ? queue.takeModelCallCaptureReceipt?.(id) : undefined;
      });
    },
    async appendMappedEvent(
      mapped: { event: string; payload: Record<string, unknown> },
      occurrenceId?: string,
      observed = false,
    ) {
      return serialize(async () => {
        assertActive();
        const event = coerceWireEvent(mapped.event, mapped.payload);
        if (
          event.type === "RUN_STARTED" || event.type === "RUN_FINISHED" ||
          event.type === "RUN_ERROR" || event.type === "MODEL_CALL_COMPLETED"
        ) {
          if (event.type !== "RUN_STARTED") await flush();
          return;
        }
        // The framework still sends the public context over SSE after the durable append.
        if (
          entryAcknowledged && event.type === "RUNTIME_EVENT_RECORDED" &&
          event.kind === "runtime_context"
        ) return;
        if (event.type === "TOOL_CALL_START" && !observed && !occurrenceId) {
          throw new Error("Project tool start lacks private occurrence");
        }
        await append(
          event as ConversationRunEvent,
          event.type === "TOOL_CALL_START" && !observed ? occurrenceId : undefined,
        );
      });
    },
    close() {
      revokeRuntimeObservationWriterCapability(observationWriter);
      active = false;
      closed = true;
      for (const p of admissions.values()) p.reject(new Error("Project event writer closed"));
      mirror.dispose();
    },
  });
}
const writers = createPrivateWeakStore<
  RuntimeRunAgentInput,
  ReturnType<typeof createProjectEventWriter>
>();
export function bindProjectEventWriter(
  input: RuntimeRunAgentInput,
  writer: ReturnType<typeof createProjectEventWriter>,
) {
  if (writers.get(input)) throw new Error("Project writer already bound");
  writers.set(input, writer);
}
export function getProjectEventWriter(input: RuntimeRunAgentInput) {
  return writers.get(input);
}
