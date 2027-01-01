import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DurableRunEventPersistenceError } from "#veryfront/agent/hosted/durable-run-event-sink.ts";
import type { RunEgressReply } from "#veryfront/agent/hosted/run-credential-egress-client.ts";
import { createProjectRunObservationMirror } from "./observation-mirror.ts";

const canonicalRunId = "bbbb0000-0000-4000-8000-000000000002";

interface SentAppend {
  endpoint: string;
  body: Record<string, unknown>;
  digest: string | undefined;
}

function reply(status: number, body?: unknown): RunEgressReply {
  return {
    status,
    body: body === undefined ? null : new Response(JSON.stringify(body)).body,
  };
}

function createMirror(replies: Array<(sent: SentAppend) => RunEgressReply>) {
  const sent: SentAppend[] = [];
  let latestEventId = 0;
  const mirror = createProjectRunObservationMirror({
    stepName: "task",
    projectId: "aaaa0000-0000-4000-8000-000000000001",
    runId: "run-1",
    canonicalRunId,
    attemptId: "attempt-1",
    abortSignal: new AbortController().signal,
    send: (endpoint, body, _signal, digest) => {
      const append = { endpoint, body: JSON.parse(body), digest };
      sent.push(append);
      const next = replies.shift();
      if (next) return Promise.resolve(next(append));
      latestEventId += (append.body.events as unknown[]).length;
      return Promise.resolve(
        reply(200, { run_id: canonicalRunId, latest_event_id: latestEventId }),
      );
    },
  });
  return { mirror, sent };
}

describe("project run observation mirror", () => {
  it("records the execution entry once under one key when a transient rejection is retried", async () => {
    const { mirror, sent } = createMirror([() => reply(503)]);

    await mirror.appendExecutionEntry();

    assertEquals(sent.length, 2);
    assertEquals(sent[0]!.digest, sent[1]!.digest);
    assertEquals(sent[1]!.body.events, [{
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "runtime_context",
      value: { runId: "run-1" },
    }]);
    const observations = sent[1]!.body.runtime_observations as { observations: unknown[] };
    assertEquals((observations.observations[0] as { kind: string }).kind, "execution_entry");
    assertEquals(mirror.getSnapshot().latestEventId, 1);
  });

  it("batches buffered events on flush and advances the cursor from the receipt", async () => {
    const { mirror, sent } = createMirror([]);

    await mirror.appendEvents([{ type: "TEXT_MESSAGE_START" }, { type: "TEXT_MESSAGE_END" }]);
    assertEquals(sent.length, 0);
    const snapshot = await mirror.flush();

    assertEquals(sent.length, 1);
    assertEquals(sent[0]!.endpoint, "events");
    assertEquals(sent[0]!.body.events, [{ type: "TEXT_MESSAGE_START" }, {
      type: "TEXT_MESSAGE_END",
    }]);
    assertEquals(snapshot.latestEventId, 2);
    assertEquals(snapshot.pendingEventCount, 0);
    assertEquals(snapshot.hasFlushTimer, false);
  });

  it("closes only the advisory lane after a non-authority rejection", async () => {
    const { mirror, sent } = createMirror([() => reply(500)]);

    await mirror.appendAdvisoryEvent({ type: "CUSTOM", name: "progress" });
    await mirror.appendAdvisoryEvent({ type: "CUSTOM", name: "progress" });
    await mirror.appendExecutionEntry();

    assertEquals(sent.length, 2);
    assertEquals(sent[1]!.body.runtime_observations !== undefined, true);
    assertEquals(mirror.getSnapshot().disabled, false);
  });

  it("disables the mirror when an advisory append loses authority over the run", async () => {
    const { mirror, sent } = createMirror([() => reply(403)]);

    await assertRejects(
      () => mirror.appendAdvisoryEvent({ type: "CUSTOM", name: "progress" }),
      DurableRunEventPersistenceError,
      "Project run observation append failed (403)",
    );

    assertEquals(mirror.getSnapshot().disabled, true);
    await assertRejects(
      () => mirror.appendTaskStep(true),
      DurableRunEventPersistenceError,
      "Project run observation sink is disabled",
    );
    assertEquals(sent.length, 1);
  });

  it("rejects a receipt that names a different run and disables the mirror", async () => {
    const { mirror } = createMirror([() => reply(200, { run_id: "other-run" })]);

    await assertRejects(
      () => mirror.appendTaskStep(true),
      DurableRunEventPersistenceError,
      "identified a different run",
    );
    assertEquals(mirror.getSnapshot().disabled, true);
  });
});
