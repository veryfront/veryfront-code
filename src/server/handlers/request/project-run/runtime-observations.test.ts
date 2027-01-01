import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createKnowledgeRuntimeProgressBridge,
  type ProjectRunObservationMirror,
  shouldObserveProjectRunRuntime,
  withProjectRunRuntimeObservations,
} from "./runtime-observations.ts";

const request = {
  runId: "10000000-1000-4000-8000-100000000001",
  canonicalRunId: "10000000-1000-4000-8000-100000000002",
  projectId: "10000000-1000-4000-8000-100000000003",
  kind: "task",
  target: "task:ingest",
} as const;

function fixture() {
  const calls: string[] = [];
  const snapshot = {
    latestEventId: 0,
    latestExternalEventSequence: 0,
    pendingEventCount: 0,
    consecutiveFailures: 0,
    disabled: false,
    hasFlushTimer: false,
    hasRetryTimer: false,
    inFlight: false,
  };
  const mirror: ProjectRunObservationMirror = {
    async appendExecutionEntry() {
      calls.push("entry");
    },
    async appendTaskStep(started, success) {
      calls.push(started ? "start" : "finish:" + success);
    },
    async appendEvents(events) {
      for (const event of events) calls.push(String(event.kind));
    },
    async handleChunk() {},
    async appendAdvisoryEvent() {
      calls.push("advisory");
    },
    async flush() {
      calls.push("flush");
      return snapshot;
    },
    getSnapshot: () => snapshot,
    dispose() {
      calls.push("dispose");
    },
  };
  const hints = {
    tokenUse: "run_event_writer",
    runId: request.runId,
    projectId: request.projectId,
    projectExecutionAttempt: {
      canonicalRunId: request.canonicalRunId,
      workerId: "worker",
      attemptId: "attempt",
    },
  };
  const input = {
    createMirror: () => mirror,
    request,
    abortSignal: new AbortController().signal,
    eventToken: "test." + btoa(JSON.stringify(hints)) + ".signature",
    hostAppend: () => Promise.reject(new Error("Unexpected transport call")),
  };
  return { calls, input };
}

describe("project run runtime observations", () => {
  it("observes workflows and ordinary tasks, excluding evaluation and artifact builds", () => {
    assertEquals(shouldObserveProjectRunRuntime(request), true);
    for (
      const target of [
        "task:eval",
        "task:release-asset-build",
        "task:dependency-artifact-build",
        "task:style-artifact-build",
      ]
    ) {
      assertEquals(shouldObserveProjectRunRuntime({ ...request, target }), false);
      assertEquals(shouldObserveProjectRunRuntime({ ...request, target, kind: "workflow" }), true);
    }
  });

  it("flushes before each task step and scopes the progress bridge to execution", async () => {
    const { calls, input } = fixture();
    const result = await withProjectRunRuntimeObservations({
      ...input,
      operation: async (lifecycle) => {
        assertEquals(createKnowledgeRuntimeProgressBridge() !== undefined, true);
        await lifecycle?.started();
        await lifecycle?.finished(false);
        return { success: false };
      },
    });
    assertEquals(result, { success: false });
    assertEquals(calls, ["entry", "flush", "start", "flush", "finish:false", "flush", "dispose"]);
    assertEquals(createKnowledgeRuntimeProgressBridge(), undefined);
  });

  it("flushes a probe before the operation and drains on failure", async () => {
    const { calls, input } = fixture();
    const failure = new Error("probe failed");
    const error = await assertRejects(() =>
      withProjectRunRuntimeObservations({
        ...input,
        entry: "runtime_ownership_index_probe",
        operation: () => {
          calls.push("probe");
          return Promise.reject(failure);
        },
      })
    );
    assertEquals(error, failure);
    assertEquals(calls, [
      "runtime_ownership_index_probe_started",
      "flush",
      "probe",
      "flush",
      "dispose",
    ]);
  });
});
