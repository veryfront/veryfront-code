import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  decodeRunnerFramePayload,
  encodeRunnerFrame,
  MAX_RUNNER_FRAME_BYTES,
  MAX_RUNNER_FRAME_DEPTH,
  readRunnerFrames,
  RunnerFrameError,
  type RunnerFrameSource,
} from "./runner-frame-codec.ts";

function roundTrip(value: unknown): unknown {
  return decodeRunnerFramePayload(encodeRunnerFrame(value).subarray(4));
}

/** A byte stream that hands out its bytes a few at a time. */
function sourceOf(bytes: Uint8Array, step = 3): RunnerFrameSource {
  let offset = 0;
  return {
    read(buffer) {
      if (offset >= bytes.byteLength) return Promise.resolve(null);
      const count = Math.min(step, buffer.byteLength, bytes.byteLength - offset);
      buffer.set(bytes.subarray(offset, offset + count));
      offset += count;
      return Promise.resolve(count);
    },
  };
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

describe("runner frame codec", () => {
  it("carries the values a worker message is made of", () => {
    const message = {
      type: "result",
      id: "request-1",
      nested: { list: [1, "two", null, true, undefined], missing: undefined },
      body: new Uint8Array([0, 1, 2, 255]),
      empty: new Uint8Array(0),
      count: 12n,
      odd: [NaN, Infinity, -Infinity, -0],
    };

    const decoded = roundTrip(message) as typeof message;

    assertEquals(decoded.type, "result");
    assertEquals(decoded.nested.list, [1, "two", null, true, undefined]);
    assert(Object.hasOwn(decoded.nested, "missing"));
    assertEquals(decoded.body, new Uint8Array([0, 1, 2, 255]));
    assertEquals(decoded.empty.byteLength, 0);
    assertEquals(decoded.count, 12n);
    assert(Number.isNaN(decoded.odd[0]));
    assertEquals(decoded.odd[1], Infinity);
    assertEquals(decoded.odd[2], -Infinity);
    assert(Object.is(decoded.odd[3], -0));
  });

  it("gives an ArrayBuffer back as an ArrayBuffer", () => {
    const decoded = roundTrip({ buffer: new Uint8Array([7, 8]).buffer }) as { buffer: ArrayBuffer };

    assert(decoded.buffer instanceof ArrayBuffer);
    assertEquals(new Uint8Array(decoded.buffer), new Uint8Array([7, 8]));
  });

  it("encodes only the bytes a view covers", () => {
    const backing = new Uint8Array([9, 1, 2, 3, 9]);

    const decoded = roundTrip(backing.subarray(1, 4));

    assertEquals(decoded, new Uint8Array([1, 2, 3]));
  });

  it("keeps data whose keys look like the codec's own tags", () => {
    const value = { $vf: "b", o: 0, l: 4, inner: { $vf: "u" }, __proto__: null };
    const withProtoKey = JSON.parse('{"__proto__": {"polluted": true}}');

    assertEquals(roundTrip(value), { $vf: "b", o: 0, l: 4, inner: { $vf: "u" } });
    const decoded = roundTrip(withProtoKey) as Record<string, unknown>;
    assert(Object.hasOwn(decoded, "__proto__"));
    assertEquals(Object.getOwnPropertyDescriptor(decoded, "__proto__")?.value, { polluted: true });
    assertEquals(Object.getPrototypeOf(decoded), Object.prototype);
    assertEquals(({} as Record<string, unknown>).polluted, undefined);
  });

  it("refuses values it cannot represent", () => {
    for (const value of [new Map(), new Date(0), () => 1, Symbol("s"), new Uint16Array(2)]) {
      assertThrows(() => encodeRunnerFrame({ value }), RunnerFrameError);
    }
    let deep: unknown = 1;
    for (let depth = 0; depth <= MAX_RUNNER_FRAME_DEPTH + 1; depth++) deep = [deep];
    assertThrows(() => encodeRunnerFrame(deep), RunnerFrameError);
  });

  it("rejects a frame whose byte range leaves its binary section", () => {
    const json = new TextEncoder().encode('{"$vf":"b","o":2,"l":9}');
    const payload = new Uint8Array(4 + json.byteLength + 4);
    new DataView(payload.buffer).setUint32(0, json.byteLength);
    payload.set(json, 4);

    assertThrows(() => decodeRunnerFramePayload(payload), RunnerFrameError);
  });

  it("rejects malformed payloads", () => {
    const badJson = new Uint8Array([0, 0, 0, 1, 0x7b]);
    const jsonTooLong = new Uint8Array([0, 0, 0, 9, 0x31]);
    const unknownTag = encodeRunnerFrame({}).subarray(4);
    const tagged = new TextEncoder().encode('{"$vf":"zz"}');
    const unknown = new Uint8Array(4 + tagged.byteLength);
    new DataView(unknown.buffer).setUint32(0, tagged.byteLength);
    unknown.set(tagged, 4);

    assertThrows(() => decodeRunnerFramePayload(new Uint8Array(2)), RunnerFrameError);
    assertThrows(() => decodeRunnerFramePayload(badJson), RunnerFrameError);
    assertThrows(() => decodeRunnerFramePayload(jsonTooLong), RunnerFrameError);
    assertThrows(() => decodeRunnerFramePayload(unknown), RunnerFrameError);
    assertEquals(decodeRunnerFramePayload(unknownTag), {});
  });

  it("reads consecutive frames from a stream that delivers partial reads", async () => {
    const stream = concat(
      encodeRunnerFrame({ type: "ping", id: "a" }),
      encodeRunnerFrame({ type: "chunk", bytes: new Uint8Array([1, 2, 3]) }),
    );
    const messages: unknown[] = [];

    for await (const message of readRunnerFrames(sourceOf(stream))) messages.push(message);

    assertEquals(messages, [
      { type: "ping", id: "a" },
      { type: "chunk", bytes: new Uint8Array([1, 2, 3]) },
    ]);
  });

  it("fails when the stream ends inside a frame", async () => {
    const frame = encodeRunnerFrame({ type: "ping", id: "a" });

    await assertRejects(
      async () => {
        for await (const _ of readRunnerFrames(sourceOf(frame.subarray(0, frame.byteLength - 2)))) {
          // drain
        }
      },
      RunnerFrameError,
    );
  });

  it("refuses a frame that announces more than the limit without reading it", async () => {
    const prefix = new Uint8Array(4);
    new DataView(prefix.buffer).setUint32(0, MAX_RUNNER_FRAME_BYTES + 1);
    let reads = 0;
    const source: RunnerFrameSource = {
      read(buffer) {
        reads++;
        if (reads > 1) throw new Error("read past the length prefix");
        buffer.set(prefix);
        return Promise.resolve(4);
      },
    };

    await assertRejects(
      async () => {
        for await (const _ of readRunnerFrames(source)) {
          // drain
        }
      },
      RunnerFrameError,
    );
    assertEquals(reads, 1);
  });
});
