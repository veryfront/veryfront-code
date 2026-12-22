import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";
import { checkRunOutputLimit } from "#veryfront/task/run-output-limit.ts";
import { createExecutorChannel } from "#veryfront/agent/executor/channel.ts";
import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { JsonValue } from "#veryfront/schemas/index.ts";
import {
  encodeExecutorFrame,
  EXECUTOR_MAX_FRAME_BYTES,
} from "#veryfront/agent/executor/protocol.ts";
import {
  decodeProjectRunOutput,
  encodeProjectRunOutput,
} from "#veryfront/agent/hosted/project-run-output-stream.ts";
const binding = { allocationId: "allocation", invocationId: "invocation", generation: 1 };
const frame = (value: JsonValue, index: number) => ({
  version: 1 as const,
  binding,
  sequence: index,
  message: { type: "data" as const, id: 1, index, value },
});
describe("project run output transport", () => {
  it("preserves large-array output while leaving request node limits unchanged", async () => {
    const output = Array(100000).fill(0);
    assertEquals(checkRunOutputLimit(output), null);
    assertEquals(snapshotBoundedJsonValue({ result: output }).success, false);
    const result = { body: { result: output } };
    assertEquals(
      await decodeProjectRunOutput(encodeProjectRunOutput(Promise.resolve(result))),
      result,
    );
  });
  it("preserves serializable nesting and keys beyond request-only ceilings", async () => {
    let deep: JsonValue = null;
    for (let index = 0; index < 300; index++) deep = { child: deep };
    const result = { body: { result: { ["k".repeat(20000)]: deep } } };
    assertEquals(checkRunOutputLimit(result.body.result), null);
    assertEquals(
      await decodeProjectRunOutput(encodeProjectRunOutput(Promise.resolve(result))),
      result,
    );
  });
  it("does not invoke inherited serialization hooks after authored code executes", async () => {
    const prior = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
    let calls = 0;
    Object.defineProperty(Array.prototype, "toJSON", {
      configurable: true,
      value() {
        calls++;
        return "forged";
      },
    });
    try {
      const result = { body: { result: [1, 2, 3] } };
      assertEquals(
        await decodeProjectRunOutput(encodeProjectRunOutput(Promise.resolve(result))),
        result,
      );
      assertEquals(calls, 0);
    } finally {
      if (prior) Object.defineProperty(Array.prototype, "toJSON", prior);
      else Reflect.deleteProperty(Array.prototype, "toJSON");
    }
  });

  it("delivers a near-limit result through real channels with bounded frames and stream credit", async () => {
    const result = { body: { result: "x".repeat(1024 * 1024 - 24) } };
    const toServer = new TransformStream<Uint8Array, Uint8Array>();
    const toClient = new TransformStream<Uint8Array, Uint8Array>();
    const client = createExecutorChannel({
      binding,
      transport: { readable: toClient.readable, writable: toServer.writable },
    });
    const server = createExecutorChannel({
      binding,
      transport: { readable: toServer.readable, writable: toClient.writable },
      operations: new Map([["project.run.execute", {
        mode: "stream",
        handle: () => encodeProjectRunOutput(Promise.resolve(result)),
      }]]),
    });
    try {
      await Promise.all([client.ready, server.ready]);
      assertEquals(await decodeProjectRunOutput(client.stream("project.run.execute", {})), result);
    } finally {
      client.close();
      server.close();
      await Promise.all([client.settled, server.settled]);
    }
  });

  for (const body of ["x".repeat(1024 * 1024 - 24), '😀"\u0000'.repeat(100000)]) {
    it("preserves a supported result larger than a single framed response", async () => {
      const result = { status: 200, body: { result: body } };
      assertThrows(() => encodeExecutorFrame(frame(result, 0)));
      let count = 0;
      async function* framed() {
        for await (const chunk of encodeProjectRunOutput(Promise.resolve(result))) {
          assert(encodeExecutorFrame(frame(chunk, count++)).byteLength <= EXECUTOR_MAX_FRAME_BYTES);
          yield chunk;
        }
      }
      assertEquals(await decodeProjectRunOutput(framed()), result);
      assert(count > 1);
    });
  }
  it("keeps the existing aggregate transport byte budget", async () => {
    await assertRejects(() =>
      decodeProjectRunOutput(
        encodeProjectRunOutput(Promise.resolve({ body: "x".repeat(4 * 1024 * 1024 + 1) })),
      )
    );
  });
  for (
    const chunks of [
      ["{"],
      [true],
      [""],
      ["x".repeat(32769)],
      Array.from({ length: 129 }, () => " "),
    ]
  ) {
    it("refuses malformed, incomplete or over-budget streams", async () => {
      async function* stream() {
        for (const chunk of chunks) yield chunk;
      }
      await assertRejects(() => decodeProjectRunOutput(stream()));
    });
  }
  it("cancels the producer when a frame is invalid", async () => {
    let returned = false;
    async function* stream() {
      try {
        yield false;
        yield "null";
      } finally {
        returned = true;
      }
    }
    await assertRejects(() => decodeProjectRunOutput(stream()));
    assertEquals(returned, true);
  });
});
