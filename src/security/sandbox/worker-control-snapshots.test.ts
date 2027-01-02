import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  snapshotControlMessageId,
  snapshotSSRExecutionOpen,
  snapshotStreamCredit,
  snapshotWorkerEgressBootstrapOptions,
} from "./worker-control-snapshots.ts";
import { MAX_WORKER_REQUEST_ID_CHARS, MAX_WORKER_SSR_OUTPUT_CHUNKS } from "./worker-types.ts";

describe("worker control message snapshots", () => {
  it("reads a bounded own data ID without invoking accessors", () => {
    const id = "a".repeat(MAX_WORKER_REQUEST_ID_CHARS);
    assertEquals(snapshotControlMessageId({ id }), id);
    const accessor = {
      get id() {
        throw new Error("unexpected getter");
      },
    };
    for (const value of [null, Object.create({ id }), accessor, { id: id + "a" }, { id: 1 }]) {
      assertEquals(snapshotControlMessageId(value), "");
    }
  });

  const execution = { id: "render", generation: "generation", token: "execution" };

  it("accepts string and stream delivery and bounds execution identifiers", () => {
    const open = { ...execution, type: "ssr-execution-open", delivery: "stream" };
    for (const delivery of ["string", "stream"]) {
      const message = { ...open, delivery, token: "a".repeat(256) };
      assertEquals(snapshotSSRExecutionOpen(message), message);
    }
    for (
      const invalid of [
        { delivery: "bytes" },
        { type: "stream-credit" },
        { generation: "" },
        { token: "a".repeat(257) },
        { sequence: 1 },
      ]
    ) {
      assertThrows(() => snapshotSSRExecutionOpen({ ...open, ...invalid }), TypeError);
    }
  });

  it("requires a stream credit with an integer sequence within the output limit", () => {
    const credit = { ...execution, type: "stream-credit" };
    for (const sequence of [1, MAX_WORKER_SSR_OUTPUT_CHUNKS]) {
      assertEquals(snapshotStreamCredit({ ...credit, sequence }), { ...credit, sequence });
    }
    for (const sequence of [0, 1.5, "1", MAX_WORKER_SSR_OUTPUT_CHUNKS + 1]) {
      assertThrows(() => snapshotStreamCredit({ ...credit, sequence }), TypeError, "sequence");
    }
  });

  it("copies nested bootstrap settings and omits undefined options", () => {
    const options = { allowInternalEgress: false };
    assertEquals(
      snapshotWorkerEgressBootstrapOptions({ ...options, httpBroker: undefined }),
      options,
    );
    const httpBroker = { url: "https://broker.example", token: "fixture", path: "broker.sock" };
    const snapshot = snapshotWorkerEgressBootstrapOptions({ ...options, httpBroker });
    httpBroker.path = "changed";
    assertEquals(snapshot.httpBroker, { ...httpBroker, path: "broker.sock" });
    assertThrows(() => snapshotWorkerEgressBootstrapOptions({ allowInternalEgress: 0 }), TypeError);
    assertThrows(
      () => snapshotWorkerEgressBootstrapOptions({ ...options, extra: true }),
      TypeError,
    );
  });

  it("accepts port zero only for socket paths and bounds TCP ports", () => {
    const proxy = { hostname: "proxy.example", username: "user", password: "fixture" };
    const options = { allowInternalEgress: false };
    for (const address of [{ path: "proxy.sock", port: 0 }, { port: 1 }, { port: 65_535 }]) {
      const message = { ...options, socksProxy: { ...proxy, ...address } };
      assertEquals(snapshotWorkerEgressBootstrapOptions(message), message);
    }
    for (const port of [0, 1.5, 65_536]) {
      const message = { ...options, socksProxy: { ...proxy, port } };
      assertThrows(() => snapshotWorkerEgressBootstrapOptions(message), TypeError, "socksProxy");
    }
  });
});
