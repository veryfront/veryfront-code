import {
  assertEquals,
  assertInstanceOf,
  assertNotStrictEquals,
  assertStrictEquals,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { Message, MessagePart } from "../types.ts";
import {
  cloneMessageForCommit,
  cloneStructuredValuePreservingOpaque,
} from "./message-commit-snapshot.ts";

const unreadableObject = () =>
  new Proxy({}, {
    getPrototypeOf() {
      throw new Error("prototype refused");
    },
    ownKeys() {
      throw new Error("keys refused");
    },
  });

describe("message commit snapshots", () => {
  it("detaches cyclic values and rebuilds URLs", () => {
    const source = { url: new URL("https://example.com/a"), list: [1, { n: 2 }], self: {} };
    source.self = source;

    const clone = cloneStructuredValuePreservingOpaque(source);
    assertNotStrictEquals(clone, source);
    assertStrictEquals(clone.self, clone);
    assertInstanceOf(clone.url, URL);
    assertNotStrictEquals(clone.url, source.url);
    assertEquals(clone.url.href, "https://example.com/a");
    (clone.list[1] as { n: number }).n = 3;
    assertEquals((source.list[1] as { n: number }).n, 2);
  });

  it("rejects an uncopyable object unless opaque objects are allowed", () => {
    const opaque = unreadableObject();
    assertThrows(() => cloneStructuredValuePreservingOpaque({ opaque }), TypeError);
    const clone = cloneStructuredValuePreservingOpaque({ opaque }, true);
    assertStrictEquals(clone.opaque, opaque);
  });

  it("detaches message parts and keeps only own or known fields", () => {
    const args = { q: "x" };
    const message: Message = {
      id: "m1",
      role: "assistant",
      parts: [
        { type: "text", text: "hi" },
        { type: "tool-call", toolCallId: "c1", toolName: "search", args } as MessagePart,
      ],
      metadata: { tag: "a" },
    } as Message;

    const snapshot = cloneMessageForCommit(message);
    assertEquals(snapshot.id, "m1");
    assertEquals(snapshot.role, "assistant");
    assertEquals(snapshot.parts, message.parts);
    assertNotStrictEquals(snapshot.parts[1], message.parts[1]);
    assertNotStrictEquals((snapshot.parts[1] as { args: unknown }).args, args);
    assertEquals(snapshot.metadata, { tag: "a" });
    assertStrictEquals(Object.getPrototypeOf(snapshot), null);
  });

  it("copies provider-visible fields from a part that refuses descriptor enumeration", () => {
    const part = new Proxy({ type: "text", text: "kept", extra: 1 }, {
      getOwnPropertyDescriptor() {
        throw new Error("descriptors refused");
      },
    }) as unknown as MessagePart;

    const snapshot = cloneMessageForCommit({ id: "m2", role: "user", parts: [part] });
    assertEquals(snapshot.parts, [{ type: "text", text: "kept" }]);
  });
});
