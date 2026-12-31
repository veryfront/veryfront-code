import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { ExecutorMetricSample } from "#veryfront/metrics/executor-sink.ts";
import type { ExecutorBinding } from "../executor/protocol.ts";
import type { ExecutorOperation, ExecutorOperationContext } from "../executor/channel.ts";
import { createExecutorMetricsBroker } from "./executor-metrics-bridge.ts";
import { EXECUTOR_METRICS_OPERATION } from "./executor-metrics-exporter.ts";

const binding: ExecutorBinding = { allocationId: "alloc-1", generation: 1, invocationId: "inv-1" };

function context(overrides: Partial<ExecutorBinding> = {}): ExecutorOperationContext {
  return {
    binding: { ...binding, ...overrides },
    signal: new AbortController().signal,
    deadline: Date.now() + 5_000,
  };
}

const sample = (name = "requests_total", attributes: Record<string, string | number> = {}) => ({
  kind: "counter",
  name,
  value: 1,
  attributes,
});

function setup(
  options: { record?: (projectId: string, sample: ExecutorMetricSample) => void } = {},
) {
  let clock = 1_000_000;
  const recorded: [string, ExecutorMetricSample][] = [];
  const broker = createExecutorMetricsBroker({
    expectedBinding: binding,
    projectId: "admitted-project",
    record: options.record ?? ((projectId, sample) => recorded.push([projectId, sample])),
    now: () => clock,
  });
  const operation = broker.get(EXECUTOR_METRICS_OPERATION) as Extract<
    ExecutorOperation,
    { mode: "unary" }
  >;
  const send = (samples: unknown[], ctx = context()) =>
    operation.handle({ samples } as Parameters<typeof operation.handle>[0], ctx) as {
      accepted: number;
      dropped: number;
    };
  return { send, recorded, advance: (ms: number) => clock += ms, operation };
}

const batch = (size: number, name: (i: number) => string = () => "requests_total", offset = 0) =>
  Array.from({ length: size }, (_, i) => sample(name(i + offset)));

describe("agent/hosted/executor-metrics-bridge", () => {
  it("exposes one unary metrics operation", () => {
    const { operation } = setup();
    assertEquals(operation.mode, "unary");
  });

  it("files samples under the admitted project, whatever labels they carry", () => {
    const { send, recorded } = setup();
    assertEquals(send([sample("requests_total", { projectId: "other-project" })]), {
      accepted: 1,
      dropped: 0,
    });
    assertEquals(recorded.length, 1);
    assertEquals(recorded[0]![0], "admitted-project");
  });

  for (const field of ["allocationId", "invocationId"] as const) {
    it(`refuses samples from another ${field}`, () => {
      const { send, recorded } = setup();
      assertThrows(
        () => send([sample()], context({ [field]: "other" })),
        TypeError,
        "Executor metrics are not authorized",
      );
      assertEquals(recorded.length, 0);
    });
  }

  it("refuses samples from another generation", () => {
    const { send } = setup();
    assertThrows(() => send([sample()], context({ generation: 2 })), TypeError, "not authorized");
  });

  it("refuses malformed batches", () => {
    const { send } = setup();
    for (
      const samples of [
        [],
        batch(101),
        [{ ...sample(), extra: true }],
        [{ ...sample(), kind: "summary" }],
        [{ ...sample(), name: "" }],
      ]
    ) {
      assertThrows(() => send(samples), TypeError, "Invalid executor metrics data");
    }
  });

  it("drops samples whose name or labels the metrics module would refuse", () => {
    const { send, recorded } = setup();
    assertEquals(
      send([sample("bad name"), sample("ok_total", { "bad key": "v" }), sample("ok_total")]),
      { accepted: 1, dropped: 2 },
    );
    assertEquals(recorded.length, 1);
  });

  it("allows a burst of 500 samples, then refills at 100 per second", () => {
    const { send, advance } = setup();
    for (let i = 0; i < 5; i++) assertEquals(send(batch(100)), { accepted: 100, dropped: 0 });
    assertEquals(send(batch(10)), { accepted: 0, dropped: 10 });
    advance(500);
    assertEquals(send(batch(60)), { accepted: 50, dropped: 10 });
    advance(60_000);
    for (let i = 0; i < 5; i++) assertEquals(send(batch(100)).accepted, 100);
    assertEquals(send(batch(1)).accepted, 0);
  });

  it("keeps at most 200 series per run but still accepts known series", () => {
    const { send } = setup();
    const name = (i: number) => `series_${i}`;
    assertEquals(send(batch(100, name, 0)).accepted, 100);
    assertEquals(send(batch(100, name, 100)).accepted, 100);
    assertEquals(send([sample("series_200")]), { accepted: 0, dropped: 1 });
    assertEquals(send([sample("series_0")]), { accepted: 1, dropped: 0 });
  });

  it("treats label types as part of the series key", () => {
    const { send } = setup();
    const name = (i: number) => `series_${i}`;
    send(batch(100, name, 0));
    send(batch(99, name, 100));
    assertEquals(send([sample("typed", { a: 1 })]).accepted, 1);
    assertEquals(send([sample("typed", { a: "1" })]), { accepted: 0, dropped: 1 });
    assertEquals(send([sample("typed", { a: 1 })]).accepted, 1);
  });

  it("counts a sample the recorder refuses as dropped", () => {
    const { send } = setup({
      record: () => {
        throw new Error("reserved name");
      },
    });
    assertEquals(send([sample()]), { accepted: 0, dropped: 1 });
  });
});
