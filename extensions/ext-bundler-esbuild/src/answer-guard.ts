/**
 * Shortens esbuild's answers before esbuild's own client reads them.
 *
 * An answer holds every warning and error of a build, each with its source line.
 * For a very large generated file the first ones are enough. An answer that the
 * client cannot read is not passed on.
 *
 * @module extensions/ext-bundler-esbuild/answer-guard
 */

import { Buffer } from "node:buffer";
import type { ChildProcess } from "node:child_process";

/** Longer answers are shortened. */
const LONG_ANSWER = 32 * 1024 * 1024;
/** What the errors, and the warnings, of a shortened answer may take. */
const MAX_MESSAGES_SIZE = 4 * 1024 * 1024;
/** The length of the answer, and the number of its request. */
const HEADER_BYTES = 8;
const SHORTENED = new Set(["errors", "warnings"]);

/** The types of the values in an answer. The first three are nothing, booleans and numbers. */
const TEXT = 3, BYTES = 4, LIST = 5, OBJECT = 6;
/** The bytes of a type and its value, for the types that take fewer than the others. */
const SMALL_VALUE_SIZES: readonly number[] = [1, 2];

/** A list or an object that is not complete yet. */
interface Container {
  remaining: number;
  isObject: boolean;
  isKeyNext: boolean;
  key: string;
  /** Set for a list that is shortened. */
  shortened?: { length: Buffer; kept: number; start: number };
}

/** Reads one answer in parts, and leaves out all but the first messages. */
class AnswerShortener {
  readonly #parts: Buffer[] = [];
  readonly #open: Container[] = [];
  readonly #maxMessagesSize: number;
  #size = 0;
  #rest = Buffer.alloc(0);
  /** Bytes of a text that follow. */
  #textLeft = 0;
  #isKept = true;
  #isComplete = false;

  constructor(maxMessagesSize: number) {
    this.#maxMessagesSize = maxMessagesSize;
  }

  add(chunk: Buffer): void {
    const bytes = this.#rest.length > 0 ? Buffer.concat([this.#rest, chunk]) : chunk;
    let offset = 0;
    while (offset < bytes.length) {
      if (this.#textLeft > 0) {
        const part = bytes.subarray(offset, offset + this.#textLeft);
        this.#keep(part);
        this.#textLeft -= part.length;
        offset += part.length;
        if (this.#textLeft === 0) this.#completeValue();
        continue;
      }
      const read = this.#readToken(bytes, offset);
      if (read === 0) break;
      offset += read;
    }
    this.#rest = Buffer.from(bytes.subarray(offset));
  }

  /** The shortened answer, without its header. */
  finish(): Buffer {
    if (!this.#isComplete || this.#rest.length > 0) throw new Error("Incomplete esbuild answer");
    return Buffer.concat(this.#parts);
  }

  /** Read a key, or a value up to its text. Returns 0 when there are too few bytes. */
  #readToken(bytes: Buffer, offset: number): number {
    if (this.#isComplete) throw new Error("Unreadable esbuild answer");
    const container = this.#open.at(-1);
    return container?.isKeyNext
      ? this.#readKey(container, bytes, offset)
      : this.#readValue(bytes, offset);
  }

  #readKey(container: Container, bytes: Buffer, offset: number): number {
    const available = bytes.length - offset;
    if (available < 4) return 0;
    const size = 4 + bytes.readUInt32LE(offset);
    if (available < size) return 0;
    if (this.#open.length === 1) container.key = bytes.toString("utf8", offset + 4, offset + size);
    this.#keep(bytes.subarray(offset, offset + size));
    container.isKeyNext = false;
    return size;
  }

  #readValue(bytes: Buffer, offset: number): number {
    const type = bytes[offset]!;
    if (type > OBJECT) throw new Error("Unreadable esbuild answer");
    const size = SMALL_VALUE_SIZES[type] ?? 5;
    if (bytes.length - offset < size) return 0;
    const token = bytes.subarray(offset, offset + size);
    if (type === LIST || type === OBJECT) {
      this.#openContainer(type, token);
      return size;
    }
    this.#keep(token);
    if (type === TEXT || type === BYTES) this.#textLeft = token.readUInt32LE(1);
    if (this.#textLeft === 0) this.#completeValue();
    return size;
  }

  #openContainer(type: number, token: Buffer): void {
    const length = token.readUInt32LE(1);
    const isObject = type === OBJECT;
    const next: Container = { remaining: length, isObject, isKeyNext: isObject, key: "" };
    const isShortened = !isObject && this.#open.length === 1 && SHORTENED.has(this.#open[0]!.key);
    const own = isShortened ? Buffer.from(token) : token;
    this.#keep(own);
    if (isShortened) next.shortened = { length: own, kept: 0, start: this.#size };
    if (length === 0) this.#completeValue();
    else this.#open.push(next);
  }

  #completeValue(): void {
    for (let container = this.#open.at(-1); container; container = this.#open.at(-1)) {
      const { shortened } = container;
      if (shortened && this.#isKept) {
        shortened.kept += 1;
        this.#isKept = this.#size - shortened.start < this.#maxMessagesSize;
      }
      container.remaining -= 1;
      container.isKeyNext = container.isObject;
      if (container.remaining > 0) return;
      if (shortened) {
        shortened.length.writeUInt32LE(shortened.kept, 1);
        this.#isKept = true;
      }
      this.#open.pop();
    }
    this.#isComplete = true;
  }

  #keep(part: Buffer): void {
    if (!this.#isKept) return;
    this.#parts.push(part);
    this.#size += part.length;
  }
}

export interface AnswerLimits {
  longAnswer?: number;
  maxMessagesSize?: number;
}

type Listener = (...args: unknown[]) => void;

/** Shorten long answers. Stop reading, and call `refuse` once, when one is unreadable. */
export function guardAnswers(
  child: Pick<ChildProcess, "stdout">,
  refuse: (cause: unknown) => void,
  { longAnswer = LONG_ANSWER, maxMessagesSize = MAX_MESSAGES_SIZE }: AnswerLimits = {},
): void {
  const stdout = child.stdout;
  if (!stdout) return;
  const addListener = stdout.on;
  const header = Buffer.alloc(HEADER_BYTES);
  let headerUsed = 0;
  let remaining = 0;
  let shortener: AnswerShortener | null = null;
  let isRefused = false;

  const read = (bytes: Buffer, pass: Listener): void => {
    let offset = 0;
    while (offset < bytes.length) {
      if (remaining > 0) {
        const part = bytes.subarray(offset, offset + remaining);
        remaining -= part.length;
        offset += part.length;
        if (!shortener) {
          pass(part);
          continue;
        }
        shortener.add(part);
        if (remaining > 0) continue;
        const answer = shortener.finish();
        shortener = null;
        header.writeUInt32LE(answer.length + HEADER_BYTES - 4, 0);
        pass(Buffer.concat([header, answer]));
        continue;
      }
      const copied = bytes.copy(header, headerUsed, offset);
      headerUsed += copied;
      offset += copied;
      if (headerUsed < HEADER_BYTES) return;
      headerUsed = 0;
      const size = header.readUInt32LE(0);
      remaining = size - (HEADER_BYTES - 4);
      if (size > longAnswer) shortener = new AnswerShortener(maxMessagesSize);
      else pass(Buffer.from(header));
    }
  };

  stdout.on = ((event: string, listener: Listener) => {
    if (event !== "data") return Reflect.apply(addListener, stdout, [event, listener]);
    return Reflect.apply(addListener, stdout, [event, (chunk: Uint8Array) => {
      if (isRefused) return;
      try {
        read(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength), listener);
      } catch (cause) {
        isRefused = true;
        refuse(cause);
      }
    }]);
  }) as typeof stdout.on;
}
