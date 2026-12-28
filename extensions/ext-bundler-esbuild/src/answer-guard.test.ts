/**
 * Long answers are shortened, and every other answer passes unchanged.
 *
 * @module extensions/ext-bundler-esbuild/answer-guard.test
 */

import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";

import { type AnswerLimits, guardAnswers } from "./answer-guard.ts";

describe("answers of the compiler process", () => {
  function setup(limits?: AnswerLimits) {
    const stdout = new EventEmitter();
    const causes: unknown[] = [];
    guardAnswers({ stdout } as unknown as ChildProcess, (cause) => causes.push(cause), limits);
    return { stdout, causes };
  }
  const limits = { longAnswer: 200, maxMessagesSize: 60 };
  const number = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    return bytes;
  };
  /** Write a value as esbuild does. */
  const encode = (value: unknown): Buffer => {
    if (value === null) return Buffer.from([0]);
    if (typeof value === "boolean") return Buffer.from([1, Number(value)]);
    if (typeof value === "number") return Buffer.concat([Buffer.from([2]), number(value)]);
    if (typeof value === "string") {
      return Buffer.concat([
        Buffer.from([3]),
        number(Buffer.byteLength(value)),
        Buffer.from(value),
      ]);
    }
    if (Array.isArray(value)) {
      return Buffer.concat([Buffer.from([5]), number(value.length), ...value.map(encode)]);
    }
    const entries = Object.entries(value as object).flatMap(([key, item]) => [
      number(Buffer.byteLength(key)),
      Buffer.from(key),
      encode(item),
    ]);
    return Buffer.concat([
      Buffer.from([6]),
      number(Object.keys(value as object).length),
      ...entries,
    ]);
  };
  const packet = (request: number, value: unknown, declared?: number) => {
    const body = Buffer.concat([number(request), encode(value)]);
    return Buffer.concat([number(declared ?? body.length), body]);
  };
  const message = (index: number) => ({ text: `message ${index}`, notes: [{ a: null }, []] });
  const messages = (count: number) => Array.from({ length: count }, (_, index) => message(index));

  it("passes answers on, however they are split", () => {
    const { stdout, causes } = setup(limits);
    const read: number[] = [];
    stdout.on("data", (chunk: Uint8Array) => read.push(...chunk));
    const bytes = Buffer.concat([
      packet(1, { errors: messages(2) }),
      packet(2, ""),
      packet(3, null),
    ]);
    for (const byte of bytes) stdout.emit("data", new Uint8Array([byte]));
    stdout.emit("data", bytes);
    assertEquals(read, [...bytes, ...bytes]);
    assertEquals(causes, []);
  });

  it("shortens only the messages of a long answer, however it is split", () => {
    const value = (count: number) => ({
      code: "é".repeat(200),
      warnings: messages(count),
      nested: { errors: messages(5), empty: {} },
      errors: [],
      isDone: true,
      size: 7,
    });
    const bytes = Buffer.concat([packet(9, value(50)), packet(4, { a: 1 })]);
    const expected = Buffer.concat([packet(9, value(2)), packet(4, { a: 1 })]);
    for (const size of [1, 3, 64, bytes.length]) {
      const { stdout, causes } = setup(limits);
      const read: Uint8Array[] = [];
      stdout.on("data", (chunk: Uint8Array) => read.push(chunk));
      for (let start = 0; start < bytes.length; start += size) {
        stdout.emit("data", bytes.subarray(start, start + size));
      }
      assertEquals(Buffer.concat(read).toString("hex"), expected.toString("hex"));
      assertEquals(causes, []);
    }
  });

  it("refuses an answer that nobody can read", () => {
    const mismatched = packet(1, { errors: messages(50) }, 300);
    const extra = packet(1, null, 400);
    for (const bytes of [mismatched, Buffer.concat([extra, Buffer.alloc(395)])]) {
      const { stdout, causes } = setup(limits);
      const read: Uint8Array[] = [];
      stdout.on("data", (chunk: Uint8Array) => read.push(chunk));
      stdout.emit("data", bytes);
      stdout.emit("data", packet(1, null));
      assertEquals([read.length, causes.length], [0, 1]);
    }
    const { stdout, causes } = setup();
    stdout.on("data", () => {
      throw new Error("Invalid packet");
    });
    stdout.emit("data", packet(1, null));
    stdout.emit("data", packet(1, null));
    assertEquals(causes.length, 1);
  });
});
