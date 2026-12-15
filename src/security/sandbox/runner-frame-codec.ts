/**
 * Runner frame codec
 *
 * Carries the project worker protocol over a byte stream. A frame is one
 * protocol message: a JSON tree for its structure and a binary section for
 * its bytes. Both ends reject what they cannot represent rather than guess.
 *
 * Wire shape of one frame:
 *
 *   u32 payloadLength | u32 jsonLength | json (UTF-8) | binary section
 *
 * @module security/sandbox/runner-frame-codec
 */

/** Largest frame payload either end accepts (64 MiB). */
export const MAX_RUNNER_FRAME_BYTES = 64 * 1024 * 1024;

/** Deepest value nesting either end accepts. */
export const MAX_RUNNER_FRAME_DEPTH = 128;

const TAG = "$vf";
const LENGTH_PREFIX_BYTES = 4;

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** The value cannot cross the runner boundary, or a received frame is malformed. */
export class RunnerFrameError extends TypeError {
  constructor(detail: string) {
    super(`Runner frame ${detail}`);
    this.name = "RunnerFrameError";
  }
}

interface BinarySection {
  chunks: Uint8Array[];
  length: number;
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function appendBinary(section: BinarySection, bytes: Uint8Array, kind: "b" | "a"): JsonValue {
  const offset = section.length;
  section.chunks.push(bytes);
  section.length += bytes.byteLength;
  return { [TAG]: kind, o: offset, l: bytes.byteLength };
}

function encodeValue(value: unknown, section: BinarySection, depth: number): JsonValue {
  if (depth > MAX_RUNNER_FRAME_DEPTH) throw new RunnerFrameError("value is nested too deeply");
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (value === undefined) return { [TAG]: "u" };
  if (typeof value === "number") {
    if (Number.isFinite(value) && !Object.is(value, -0)) return value;
    return { [TAG]: "n", v: Object.is(value, -0) ? "-0" : String(value) };
  }
  if (typeof value === "bigint") return { [TAG]: "i", v: value.toString() };
  if (typeof value !== "object") {
    throw new RunnerFrameError(`cannot carry a ${typeof value}`);
  }
  if (value instanceof Uint8Array) return appendBinary(section, value, "b");
  if (value instanceof ArrayBuffer) return appendBinary(section, new Uint8Array(value), "a");
  if (Array.isArray(value)) {
    const encoded: JsonValue[] = [];
    for (let index = 0; index < value.length; index++) {
      encoded.push(encodeValue(value[index], section, depth + 1));
    }
    return encoded;
  }
  if (!isPlainObject(value)) {
    throw new RunnerFrameError("cannot carry an object that is not a plain object");
  }
  const encoded: { [key: string]: JsonValue } = {};
  let escaped = false;
  for (const key of Object.keys(value)) {
    if (key === TAG) escaped = true;
    encoded[key] = encodeValue(value[key], section, depth + 1);
  }
  return escaped ? { [TAG]: "o", v: encoded } : encoded;
}

/** Encode one protocol message as a complete frame, length prefix included. */
export function encodeRunnerFrame(message: unknown): Uint8Array {
  const section: BinarySection = { chunks: [], length: 0 };
  const json = new TextEncoder().encode(JSON.stringify(encodeValue(message, section, 0)));
  const payloadLength = LENGTH_PREFIX_BYTES + json.byteLength + section.length;
  if (payloadLength > MAX_RUNNER_FRAME_BYTES) {
    throw new RunnerFrameError("is larger than the frame limit");
  }
  const frame = new Uint8Array(LENGTH_PREFIX_BYTES + payloadLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, payloadLength);
  view.setUint32(LENGTH_PREFIX_BYTES, json.byteLength);
  frame.set(json, 2 * LENGTH_PREFIX_BYTES);
  let offset = 2 * LENGTH_PREFIX_BYTES + json.byteLength;
  for (const chunk of section.chunks) {
    frame.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return frame;
}

function readBinary(node: { [key: string]: JsonValue }, binary: Uint8Array): Uint8Array {
  const offset = node.o;
  const length = node.l;
  if (
    typeof offset !== "number" || typeof length !== "number" ||
    !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
    offset < 0 || length < 0 || offset + length > binary.byteLength
  ) {
    throw new RunnerFrameError("has a byte range outside its binary section");
  }
  // A copy, so no decoded value aliases the frame or another value.
  return binary.slice(offset, offset + length);
}

function decodeTagged(
  node: { [key: string]: JsonValue },
  binary: Uint8Array,
  depth: number,
): unknown {
  const kind = node[TAG];
  if (kind === "u") return undefined;
  if (kind === "b") return readBinary(node, binary);
  if (kind === "a") return readBinary(node, binary).buffer;
  if (kind === "n") {
    if (node.v === "NaN") return NaN;
    if (node.v === "Infinity") return Infinity;
    if (node.v === "-Infinity") return -Infinity;
    if (node.v === "-0") return -0;
  }
  if (kind === "i" && typeof node.v === "string" && /^-?\d+$/.test(node.v)) return BigInt(node.v);
  if (kind === "o" && typeof node.v === "object" && node.v !== null && !Array.isArray(node.v)) {
    return decodeObject(node.v, binary, depth);
  }
  throw new RunnerFrameError("has an unknown tagged value");
}

function decodeObject(
  node: { [key: string]: JsonValue },
  binary: Uint8Array,
  depth: number,
): Record<string, unknown> {
  const decoded: Record<string, unknown> = {};
  for (const key of Object.keys(node)) {
    // A plain assignment to `__proto__` would set the prototype instead.
    Object.defineProperty(decoded, key, {
      value: decodeValue(node[key]!, binary, depth + 1),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return decoded;
}

function decodeValue(node: JsonValue, binary: Uint8Array, depth: number): unknown {
  if (depth > MAX_RUNNER_FRAME_DEPTH) throw new RunnerFrameError("value is nested too deeply");
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    const decoded: unknown[] = [];
    for (const item of node) decoded.push(decodeValue(item, binary, depth + 1));
    return decoded;
  }
  if (Object.hasOwn(node, TAG)) return decodeTagged(node, binary, depth);
  return decodeObject(node, binary, depth);
}

/** Decode one frame payload: the bytes after the frame's length prefix. */
export function decodeRunnerFramePayload(payload: Uint8Array): unknown {
  if (payload.byteLength < LENGTH_PREFIX_BYTES) throw new RunnerFrameError("is truncated");
  const jsonLength = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
    .getUint32(0);
  if (jsonLength > payload.byteLength - LENGTH_PREFIX_BYTES) {
    throw new RunnerFrameError("has a JSON section longer than the frame");
  }
  const jsonEnd = LENGTH_PREFIX_BYTES + jsonLength;
  let tree: JsonValue;
  try {
    tree = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        payload.subarray(LENGTH_PREFIX_BYTES, jsonEnd),
      ),
    );
  } catch {
    throw new RunnerFrameError("has a JSON section that cannot be parsed");
  }
  return decodeValue(tree, payload.subarray(jsonEnd), 0);
}

/** The read half of a byte stream, as `Deno.Conn` provides it. */
export interface RunnerFrameSource {
  read(buffer: Uint8Array): Promise<number | null>;
}

async function readExactly(source: RunnerFrameSource, length: number): Promise<Uint8Array | null> {
  const bytes = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const read = await source.read(bytes.subarray(filled));
    if (read === null) {
      if (filled === 0) return null;
      throw new RunnerFrameError("stream ended inside a frame");
    }
    filled += read;
  }
  return bytes;
}

/**
 * Read frames until the stream ends. Yields each decoded message. Throws on a
 * malformed or oversized frame; the caller must then drop the stream, because
 * its position is no longer known.
 */
export async function* readRunnerFrames(source: RunnerFrameSource): AsyncGenerator<unknown> {
  while (true) {
    const prefix = await readExactly(source, LENGTH_PREFIX_BYTES);
    if (prefix === null) return;
    const payloadLength = new DataView(prefix.buffer).getUint32(0);
    if (payloadLength > MAX_RUNNER_FRAME_BYTES) {
      throw new RunnerFrameError("is larger than the frame limit");
    }
    const payload = await readExactly(source, payloadLength);
    if (payload === null) throw new RunnerFrameError("stream ended inside a frame");
    yield decodeRunnerFramePayload(payload);
  }
}
