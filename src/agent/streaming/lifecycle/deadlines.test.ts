import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { runStreamLifecycle } from "./runner.ts";
import { createRuntimeStreamProviderAdapter } from "./runtime-provider-adapter.ts";
import {
  createControllableSignalProvider,
  createDeferred,
  createScriptedStreamProvider,
  ManualMonotonicClock,
} from "./testing.ts";

describe("stream lifecycle deadlines", () => {
  for (
    const event of [
      undefined,
      { type: "text_content", delta: "Ready." },
      { type: "tool_input_start", toolCallId: "t1", toolName: "lookup" },
      { type: "tool_input_ready", toolCallId: "t1", toolName: "lookup", input: {} },
    ] as const
  ) {
    it(`waits past heuristic ${event?.type ?? "first progress"} deadline within existing attempt budget`, async () => {
      const clock = new ManualMonotonicClock();
      const provider = createControllableSignalProvider();
      const run = runStreamLifecycle({
        provider,
        policy: {
          clock,
          streamRequiresFinish: true,
          firstProgressTimeoutMs: 10,
          semanticIdleTimeoutMs: 10,
          toolInputIdleTimeoutMs: 10,
          toolCommitGraceMs: 10,
          statusIntervalMs: 60_000,
          attemptTimeoutMs: 100,
        },
      });
      const iterator = run.frames[Symbol.asyncIterator]();
      if (event) {
        provider.resolveNext({ done: false, value: { kind: "protocol", event } });
        while (true) {
          const frame = (await iterator.next()).value;
          if (frame?.class === "semantic" && frame.event.type === event.type) break;
        }
      }
      const pending = iterator.next();
      clock.advanceBy(10);
      assertEquals(
        await Promise.race([pending.then(() => "settled"), Promise.resolve("pending")]),
        "pending",
      );
      clock.advanceBy(90);
      for await (const _frame of { [Symbol.asyncIterator]: () => iterator }) { /* drain */ }
      const outcome = await run.outcome;
      assertEquals(outcome.status, "failed");
      if (outcome.status === "failed") assertEquals(outcome.error.code, "STREAM_ATTEMPT_TIMEOUT");
      assertEquals(provider.returnCount, 1);
    });
  }

  it("accepts a required finish arriving after the heuristic idle window", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: {
        clock,
        streamRequiresFinish: true,
        semanticIdleTimeoutMs: 10,
        attemptTimeoutMs: 100,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: { type: "text_content", delta: "Ready." },
      },
    });
    await iterator.next();
    const pending = iterator.next();
    clock.advanceBy(20);
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: { type: "step_finish", finishReason: "stop" },
      },
    });
    await pending;
    for await (const _frame of { [Symbol.asyncIterator]: () => iterator }) { /* drain */ }
    const outcome = await run.outcome;
    assertEquals(outcome.status, "completed");
    assertEquals(outcome.snapshot.finishReason, "stop");
  });

  it("renews the required-finish attempt budget on provider parts beyond the original deadline", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: { clock, streamRequiresFinish: true, attemptTimeoutMs: 100 },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    for (const id of ["a", "b", "c"]) {
      const pending = iterator.next();
      clock.advanceBy(80);
      provider.resolveNext({
        done: false,
        value: { kind: "protocol", event: { type: "custom", name: id, data: null } },
      });
      assertEquals((await pending).done, false);
    }
    const pending = iterator.next();
    clock.advanceBy(80);
    provider.resolveNext({
      done: false,
      value: { kind: "protocol", event: { type: "step_finish", finishReason: "stop" } },
    });
    await pending;
    for await (const _frame of { [Symbol.asyncIterator]: () => iterator }) { /* drain */ }
    const outcome = await run.outcome;
    assertEquals(outcome.status, "completed");
    assertEquals(outcome.elapsedMs, 320);
    assertEquals(clock.pendingWaitCount, 0);
  });

  it("keeps the original attempt deadline without streamRequiresFinish despite provider activity", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: {
        clock,
        attemptTimeoutMs: 100,
        firstProgressTimeoutMs: 1_000,
        semanticIdleTimeoutMs: 1_000,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    for (const id of ["a", "b"]) {
      const pending = iterator.next();
      clock.advanceBy(40);
      provider.resolveNext({
        done: false,
        value: { kind: "protocol", event: { type: "custom", name: id, data: null } },
      });
      assertEquals((await pending).done, false);
    }
    const pending = iterator.next();
    clock.advanceBy(20);
    provider.resolveNext({
      done: false,
      value: { kind: "protocol", event: { type: "step_finish", finishReason: "stop" } },
    });
    assertEquals((await pending).done, true);
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") assertEquals(outcome.error.code, "STREAM_ATTEMPT_TIMEOUT");
    assertEquals(outcome.elapsedMs, 100);
  });

  it("counts a required-finish read once when it settles while the consumer holds a status frame", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: { clock, streamRequiresFinish: true, attemptTimeoutMs: 100, statusIntervalMs: 20 },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: { type: "tool_input_start", toolCallId: "t1", toolName: "lookup" },
      },
    });
    await iterator.next();
    const status = iterator.next();
    clock.advanceBy(20);
    assertEquals((await status).value?.class, "telemetry");
    clock.advanceBy(30);
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: { type: "tool_input_content", toolCallId: "t1", delta: "{}" },
      },
    });
    // Let the pending read settle at 50 ms without resuming the consumer.
    await Promise.resolve();
    clock.advanceBy(50);
    assertEquals((await iterator.next()).value?.event.type, "tool_input_content");
    clock.advanceBy(50);
    assertEquals((await iterator.next()).done, true);
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") assertEquals(outcome.error.code, "STREAM_ATTEMPT_TIMEOUT");
    assertEquals(outcome.elapsedMs, 150);
    assertEquals(clock.pendingWaitCount, 0);
  });

  it("lets the attempt deadline win a tie with required-finish provider activity", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: { clock, streamRequiresFinish: true, attemptTimeoutMs: 100 },
    });
    const pending = run.frames[Symbol.asyncIterator]().next();
    provider.resolveNext({
      done: false,
      value: { kind: "protocol", event: { type: "step_finish", finishReason: "stop" } },
    });
    // The read callback runs first, but observes the clock exactly at expiry.
    clock.advanceBy(100);
    assertEquals((await pending).done, true);
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") assertEquals(outcome.error.code, "STREAM_ATTEMPT_TIMEOUT");
    assertEquals(clock.pendingWaitCount, 0);
  });

  it("reports a provider failure if activity classification throws", async () => {
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider: {
        ...provider,
        isProviderActivity() {
          throw new Error("activity classifier failed");
        },
      },
      policy: { streamRequiresFinish: true },
    });
    const pending = run.frames[Symbol.asyncIterator]().next();
    provider.resolveNext({
      done: false,
      value: { kind: "protocol", event: { type: "step_finish", finishReason: "stop" } },
    });
    assertEquals((await pending).done, true);
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") assertEquals(outcome.error.source, "provider");
    assertEquals(provider.returnCount, 1);
  });

  it("expires a required-finish stream from its last provider part despite tool status telemetry", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createScriptedStreamProvider<unknown>([], { autoComplete: false });
    const adapter = createRuntimeStreamProviderAdapter({
      open: provider.open,
      options: { availableToolNames: null, providerExecutedToolNames: new Set() },
    });
    const statusDecoded = createDeferred<void>();
    const run = runStreamLifecycle({
      provider: {
        ...adapter,
        decode(part, snapshot) {
          const signals = adapter.decode(part, snapshot);
          if ((part as { type: string }).type === "data-tool-call-status") {
            statusDecoded.resolve(undefined);
          }
          return signals;
        },
      },
      policy: {
        clock,
        streamRequiresFinish: true,
        attemptTimeoutMs: 100,
        statusIntervalMs: 20,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    const start = iterator.next();
    clock.advanceBy(40);
    provider.resolveNext({
      done: false,
      value: { type: "tool-input-start", id: "t1", toolName: "lookup" },
    });
    assertEquals((await start).done, false);
    for (let i = 0; i < 4; i++) {
      const pending = iterator.next();
      clock.advanceBy(20);
      assertEquals((await pending).value?.class, "telemetry");
    }
    const pending = iterator.next();
    provider.resolveNext({
      done: false,
      value: { type: "data-tool-call-status", data: { toolCallId: "t1" } },
    });
    await statusDecoded.promise;
    clock.advanceBy(20);
    assertEquals((await pending).done, true);
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") assertEquals(outcome.error.code, "STREAM_ATTEMPT_TIMEOUT");
    assertEquals(outcome.elapsedMs, 140);
    assertEquals(provider.returnCount, 1);
    assertEquals(clock.pendingWaitCount, 0);
  });

  it("cancels a required finish wait within the existing attempt budget", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const controller = new AbortController();
    const reason = new Error("Cancelled by caller");
    const run = runStreamLifecycle({
      provider,
      policy: { clock, streamRequiresFinish: true },
      cancellations: [{ source: "runtime", signal: controller.signal }],
    });
    const pending = run.frames[Symbol.asyncIterator]().next();
    controller.abort(reason);
    await pending;
    const outcome = await run.outcome;
    assertEquals(outcome.status, "cancelled");
    if (outcome.status === "cancelled") assertEquals(outcome.source, "runtime");
  });

  for (const requireProviderFinish of [true, false]) {
    it(`handles parseable unfinished tool input without bypassing required finish (${requireProviderFinish})`, async () => {
      const clock = new ManualMonotonicClock();
      const provider = createControllableSignalProvider();
      const run = runStreamLifecycle({
        provider,
        policy: {
          clock,
          requireProviderFinish,
          toolInputIdleTimeoutMs: 15_000,
          statusIntervalMs: 60_000,
          attemptTimeoutMs: 60_000,
        },
      });
      const iterator = run.frames[Symbol.asyncIterator]();
      provider.resolveNext({
        done: false,
        value: {
          kind: "protocol",
          event: {
            type: "tool_input_start",
            toolCallId: "t1",
            toolName: "lookup",
          },
        },
      });
      await iterator.next();
      provider.resolveNext({
        done: false,
        value: {
          kind: "protocol",
          event: {
            type: "tool_input_content",
            toolCallId: "t1",
            delta: '{"query":"test"}',
          },
        },
      });
      await iterator.next();
      const pending = iterator.next();
      clock.advanceBy(15_000);
      const deadlineFrame = await pending;
      for await (const _frame of { [Symbol.asyncIterator]: () => iterator }) { /* drain */ }
      const outcome = await run.outcome;
      assertEquals(outcome.status, requireProviderFinish ? "failed" : "tool_handoff");
      if (requireProviderFinish) {
        assertEquals(deadlineFrame.done, true);
        assertEquals(outcome.snapshot.tools[0]?.phase, "input_streaming");
        assertEquals(outcome.snapshot.finishReason, null);
        if (outcome.status === "failed") {
          assertEquals(outcome.error.code, "TOOL_INPUT_TIMEOUT");
          assertEquals(outcome.error.source, "provider");
        }
      } else if (outcome.status === "tool_handoff") {
        assertEquals(outcome.snapshot.tools[0]?.input, { query: "test" });
      }
    });
  }

  it("fails at semantic idle when a committed tool never receives required provider finish", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: {
        clock,
        requireProviderFinish: true,
        semanticIdleTimeoutMs: 15_000,
        toolCommitGraceMs: 250,
        attemptTimeoutMs: 60_000,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: {
          type: "tool_input_ready",
          toolCallId: "t1",
          toolName: "lookup",
          input: {},
        },
      },
    });
    while (true) {
      const frame = (await iterator.next()).value;
      if (frame?.class === "semantic" && frame.event.type === "tool_input_ready") break;
    }
    const pending = iterator.next();
    clock.advanceBy(250);
    assertEquals(
      await Promise.race([pending.then(() => "settled"), Promise.resolve("pending")]),
      "pending",
    );
    clock.advanceBy(14_750);
    assertEquals((await pending).done, true);
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") assertEquals(outcome.error.code, "SEMANTIC_IDLE_TIMEOUT");
  });

  it("does not let five-second status telemetry extend tool-input idle", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: {
        clock,
        toolInputIdleTimeoutMs: 15_000,
        statusIntervalMs: 5_000,
        attemptTimeoutMs: 60_000,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: {
          type: "tool_input_start",
          toolCallId: "t1",
          toolName: "create_file",
        },
      },
    });
    await iterator.next();

    for (let heartbeat = 0; heartbeat < 2; heartbeat++) {
      const pending = iterator.next();
      clock.advanceBy(5_000);
      const frame = await pending;
      assertEquals(frame.value?.class, "telemetry");
    }
    const terminal = iterator.next();
    clock.advanceBy(5_000);
    await terminal;
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") {
      assertEquals(outcome.error.code, "TOOL_INPUT_TIMEOUT");
    }
    assertEquals(provider.nextCount, 2);
    assertEquals(clock.pendingWaitCount, 0);
  });

  it("pauses provider idle while a frame is held but keeps total attempt time", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: {
        clock,
        semanticIdleTimeoutMs: 15_000,
        statusIntervalMs: 5_000,
        attemptTimeoutMs: 30_000,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    const firstRead = iterator.next();
    provider.resolveNext({
      done: false,
      value: { kind: "protocol", event: { type: "text_start", id: "text-1" } },
    });
    const held = await firstRead;
    assertEquals(held.value?.class, "semantic");
    clock.advanceBy(20_000);
    assertEquals(
      await Promise.race([
        run.outcome.then(() => "settled"),
        Promise.resolve("pending"),
      ]),
      "pending",
    );

    const pending = iterator.next();
    clock.advanceBy(10_000);
    assertEquals((await pending).done, true);
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") {
      assertEquals(outcome.error.code, "STREAM_ATTEMPT_TIMEOUT");
    }
  });

  it("kills a provider that never starts after the first-progress budget", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: {
        clock,
        firstProgressTimeoutMs: 60_000,
        semanticIdleTimeoutMs: 15_000,
        statusIntervalMs: 60_000,
        attemptTimeoutMs: 300_000,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    const pending = iterator.next();

    clock.advanceBy(15_000);
    assertEquals(
      clock.pendingWaitCount,
      2,
      "the first-progress budget must outlast the semantic-idle budget for a provider that never starts",
    );

    clock.advanceBy(45_000);
    assertEquals((await pending).done, true, "the first-progress deadline must end the stream");
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed", "a provider that never starts must fail the stream");
    if (outcome.status === "failed") {
      assertEquals(
        outcome.error.code,
        "FIRST_PROGRESS_TIMEOUT",
        "a provider that never starts must fail with the first-progress code",
      );
    }
    assertEquals(
      outcome.elapsedMs,
      60_000,
      "first progress must be budgeted from firstProgressTimeoutMs",
    );
  });

  it("kills a provider that stalls mid-stream after the semantic-idle budget", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: {
        clock,
        firstProgressTimeoutMs: 60_000,
        semanticIdleTimeoutMs: 15_000,
        statusIntervalMs: 60_000,
        attemptTimeoutMs: 300_000,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    const firstRead = iterator.next();
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: { type: "text_content", id: "text-1", delta: "hello" },
      },
    });
    assertEquals(
      (await firstRead).value?.class,
      "semantic",
      "the implicit text start must surface as a semantic frame",
    );
    assertEquals(
      (await iterator.next()).value?.class,
      "diagnostic",
      "the implicit text start must be reported as a protocol repair",
    );
    assertEquals(
      (await iterator.next()).value?.class,
      "semantic",
      "the text content must surface as a semantic frame",
    );

    const pending = iterator.next();
    clock.advanceBy(14_999);
    assertEquals(
      clock.pendingWaitCount,
      2,
      "the semantic-idle budget must still be armed just before it elapses",
    );

    clock.advanceBy(1);
    assertEquals(
      clock.pendingWaitCount,
      1,
      "semantic idle must elapse on the semantic-idle budget, not the first-progress budget",
    );
    assertEquals((await pending).done, true, "the semantic-idle deadline must end the stream");
    const outcome = await run.outcome;
    assertEquals(
      outcome.status,
      "failed",
      "a provider that stalls mid-stream must fail the stream",
    );
    if (outcome.status === "failed") {
      assertEquals(
        outcome.error.code,
        "SEMANTIC_IDLE_TIMEOUT",
        "a provider that stalls mid-stream must fail with the semantic-idle code",
      );
    }
    assertEquals(
      outcome.elapsedMs,
      15_000,
      "semantic idle must be budgeted from semanticIdleTimeoutMs",
    );
  });

  it("prefers the provider deadline over a read that settled after it", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: {
        clock,
        toolInputIdleTimeoutMs: 20_000,
        statusIntervalMs: 60_000,
        attemptTimeoutMs: 120_000,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: {
          type: "tool_input_start",
          toolCallId: "t1",
          toolName: "create_file",
        },
      },
    });
    await iterator.next();

    const pending = iterator.next();
    // The clock passes the armed idle deadline before the provider part lands,
    // so the tracked read settles strictly after the deadline it lost to.
    clock.advanceBy(21_000);
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: {
          type: "tool_input_content",
          toolCallId: "t1",
          delta: '{"path":"a.md"}',
        },
      },
    });

    assertEquals(
      (await pending).done,
      true,
      "a part that settles after the idle deadline must not defer the deadline",
    );
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed", "the late part must not rescue the stalled tool input");
    if (outcome.status === "failed") {
      assertEquals(
        outcome.error.code,
        "TOOL_INPUT_TIMEOUT",
        "the provider deadline must win over a late-settled cached read",
      );
    }
  });

  it("resumes the remaining provider-wait budget after consumer backpressure", async () => {
    const clock = new ManualMonotonicClock();
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: {
        clock,
        toolInputIdleTimeoutMs: 15_000,
        statusIntervalMs: 60_000,
        attemptTimeoutMs: 60_000,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: {
          type: "tool_input_start",
          toolCallId: "t1",
          toolName: "create_file",
        },
      },
    });
    await iterator.next();

    // Registered custom metadata yields one semantic frame, but it is not one
    // of the reducer-approved semantic-progress events and cannot reset tool
    // idle.
    const heldFrame = iterator.next();
    clock.advanceBy(5_000);
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: { type: "custom", name: "provider-metadata", data: null },
      },
    });
    assertEquals((await heldFrame).value?.class, "semantic");

    clock.advanceBy(20_000);
    const pending = iterator.next();
    clock.advanceBy(9_999);
    assertEquals(
      await Promise.race([
        pending.then(() => "settled"),
        Promise.resolve("pending"),
      ]),
      "pending",
    );
    clock.advanceBy(1);
    assertEquals((await pending).done, true);
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") {
      assertEquals(outcome.error.code, "TOOL_INPUT_TIMEOUT");
      assertEquals(outcome.error.source, "tool");
    }
  });

  it("discards a cached provider result when the attempt deadline wins", async () => {
    const clock = new ManualMonotonicClock();
    clock.advanceBy(1_000);
    const provider = createControllableSignalProvider();
    const run = runStreamLifecycle({
      provider,
      policy: {
        clock,
        statusIntervalMs: 5_000,
        toolInputIdleTimeoutMs: 20_000,
        attemptTimeoutMs: 30_000,
      },
    });
    const iterator = run.frames[Symbol.asyncIterator]();
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: {
          type: "tool_input_start",
          toolCallId: "t1",
          toolName: "create_file",
        },
      },
    });
    await iterator.next();
    const status = iterator.next();
    clock.advanceBy(5_000);
    await status;
    provider.resolveNext({
      done: false,
      value: {
        kind: "protocol",
        event: {
          type: "tool_input_content",
          toolCallId: "t1",
          delta: '{"path":"a.md"}',
        },
      },
    });
    clock.advanceBy(25_000);
    const outcome = await run.outcome;
    assertEquals(outcome.status, "failed");
    if (outcome.status === "failed") {
      assertEquals(outcome.error.code, "STREAM_ATTEMPT_TIMEOUT");
      assertEquals(outcome.error.source, "runtime");
    }
    assertEquals(outcome.elapsedMs, 30_000);
    assertEquals((await iterator.next()).done, true);
  });
});
