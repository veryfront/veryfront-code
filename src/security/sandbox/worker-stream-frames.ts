import { isProxy } from "#veryfront/platform/compat/primordials/proxy.ts";
import {
  MAX_WORKER_SSR_CHUNK_BYTES,
  MAX_WORKER_SSR_OUTPUT_BYTES,
  MAX_WORKER_SSR_OUTPUT_CHUNKS,
} from "./worker-types.ts";

const apply = Reflect.apply;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getPrototypeOf = Object.getPrototypeOf;
const NativeError = Error;
const NativeTypeError = TypeError;
const NativeUint8Array = Uint8Array;
const numberIsSafeInteger = Number.isSafeInteger;
const setBytes = NativeUint8Array.prototype.set;
const readableStreamGetReader = ReadableStream.prototype.getReader;
const readableStreamReaderCancel = ReadableStreamDefaultReader.prototype.cancel;
const readableStreamReaderRead = ReadableStreamDefaultReader.prototype.read;
const readableStreamReaderReleaseLock = ReadableStreamDefaultReader.prototype.releaseLock;
const uint8ArrayPrototype = NativeUint8Array.prototype;
const typedArrayPrototype = getPrototypeOf(uint8ArrayPrototype);
const typedArrayBufferGetter = typedArrayPrototype
  ? getOwnPropertyDescriptor(typedArrayPrototype, "buffer")?.get
  : undefined;
const typedArrayByteLengthGetter = typedArrayPrototype
  ? getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get
  : undefined;
const typedArrayByteOffsetGetter = typedArrayPrototype
  ? getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")?.get
  : undefined;
const arrayBufferPrototype = ArrayBuffer.prototype;
const arrayBufferByteLengthGetter = getOwnPropertyDescriptor(
  arrayBufferPrototype,
  "byteLength",
)?.get;
const arrayBufferResizableGetter = getOwnPropertyDescriptor(
  arrayBufferPrototype,
  "resizable",
)?.get;

export const WORKER_SSR_OUTPUT_BYTE_LIMIT_ERROR = new NativeError(
  "Isolated SSR output exceeded its byte boundary",
);
export const WORKER_SSR_OUTPUT_CHUNK_LIMIT_ERROR = new NativeError(
  "Isolated SSR output exceeded its chunk boundary",
);

export interface FixedUint8View {
  readonly buffer: ArrayBuffer;
  readonly byteOffset: number;
  readonly byteLength: number;
}

export function inspectFixedUint8View(value: unknown): FixedUint8View {
  if (
    value === null ||
    typeof value !== "object" ||
    isProxy(value) ||
    getPrototypeOf(value) !== uint8ArrayPrototype ||
    !typedArrayBufferGetter ||
    !typedArrayByteLengthGetter ||
    !typedArrayByteOffsetGetter ||
    !arrayBufferByteLengthGetter
  ) {
    throw new NativeTypeError("SSR renderer emitted a non-native byte chunk");
  }

  const buffer = apply(typedArrayBufferGetter, value, []) as unknown;
  if (
    buffer === null ||
    typeof buffer !== "object" ||
    getPrototypeOf(buffer) !== arrayBufferPrototype
  ) {
    throw new NativeTypeError("SSR renderer emitted a shared byte chunk");
  }
  if (
    arrayBufferResizableGetter &&
    apply(arrayBufferResizableGetter, buffer, []) === true
  ) {
    throw new NativeTypeError("SSR renderer emitted a resizable byte chunk");
  }

  const byteOffset = apply(typedArrayByteOffsetGetter, value, []) as number;
  const byteLength = apply(typedArrayByteLengthGetter, value, []) as number;
  const bufferByteLength = apply(arrayBufferByteLengthGetter, buffer, []) as number;
  if (
    !numberIsSafeInteger(byteOffset) ||
    !numberIsSafeInteger(byteLength) ||
    byteOffset < 0 ||
    byteLength < 0 ||
    byteOffset > bufferByteLength ||
    byteLength > bufferByteLength - byteOffset
  ) {
    throw new NativeTypeError("SSR renderer emitted an invalid byte view");
  }
  return {
    buffer: buffer as ArrayBuffer,
    byteOffset,
    byteLength,
  };
}

export function copyTightSSRFrame(
  source: FixedUint8View,
  relativeOffset: number,
  byteLength: number,
): Uint8Array {
  if (
    byteLength <= 0 ||
    byteLength > MAX_WORKER_SSR_CHUNK_BYTES ||
    relativeOffset < 0 ||
    relativeOffset > source.byteLength ||
    byteLength > source.byteLength - relativeOffset
  ) {
    throw new NativeTypeError("Invalid isolated SSR frame slice");
  }
  const sourceSlice = new NativeUint8Array(
    source.buffer,
    source.byteOffset + relativeOffset,
    byteLength,
  );
  const frame = new NativeUint8Array(byteLength);
  apply(setBytes, frame, [sourceSlice]);

  const frameBuffer = typedArrayBufferGetter
    ? apply(typedArrayBufferGetter, frame, []) as ArrayBuffer
    : undefined;
  const frameOffset = typedArrayByteOffsetGetter
    ? apply(typedArrayByteOffsetGetter, frame, []) as number
    : -1;
  const frameBufferBytes = frameBuffer && arrayBufferByteLengthGetter
    ? apply(arrayBufferByteLengthGetter, frameBuffer, []) as number
    : -1;
  if (
    !frameBuffer ||
    getPrototypeOf(frameBuffer) !== arrayBufferPrototype ||
    frameOffset !== 0 ||
    frameBufferBytes !== byteLength ||
    (arrayBufferResizableGetter &&
      apply(arrayBufferResizableGetter, frameBuffer, []) === true)
  ) {
    throw new NativeError("Unable to allocate a fixed isolated SSR frame");
  }
  return frame;
}

export function frameBuffer(frame: Uint8Array): ArrayBuffer {
  return apply(typedArrayBufferGetter!, frame, []) as ArrayBuffer;
}

function checkSSRChunkLimit(count: number): void {
  if (count > MAX_WORKER_SSR_OUTPUT_CHUNKS) {
    throw WORKER_SSR_OUTPUT_CHUNK_LIMIT_ERROR;
  }
}

/**
 * Bound framework-owned SSR retention after the renderer yields each source chunk.
 *
 * This worker shares a process with the renderer and project code. Either may
 * therefore allocate a large value before the framework can observe,
 * split, account, cancel, or release it. A hard pre-allocation memory boundary
 * requires process/container isolation rather than a same-process Worker.
 */
export async function consumeSSRByteStream(
  stream: ReadableStream<Uint8Array>,
  onFrame: (frame: Uint8Array) => Promise<void> | void,
): Promise<number> {
  const reader = apply(
    readableStreamGetReader,
    stream,
    [],
  ) as ReadableStreamDefaultReader<Uint8Array>;
  let completed = false;
  let outputBytes = 0;
  let outputFrames = 0;
  let sourceChunks = 0;

  try {
    while (true) {
      const { done, value } = await apply(
        readableStreamReaderRead,
        reader,
        [],
      ) as ReadableStreamReadResult<Uint8Array>;
      if (done) {
        completed = true;
        return outputBytes;
      }

      sourceChunks += 1;
      checkSSRChunkLimit(sourceChunks);
      const source = inspectFixedUint8View(value);
      if (source.byteLength > MAX_WORKER_SSR_OUTPUT_BYTES - outputBytes) {
        throw WORKER_SSR_OUTPUT_BYTE_LIMIT_ERROR;
      }
      outputBytes += source.byteLength;

      let offset = 0;
      while (offset < source.byteLength) {
        outputFrames += 1;
        checkSSRChunkLimit(outputFrames);
        const frameBytes = Math.min(
          MAX_WORKER_SSR_CHUNK_BYTES,
          source.byteLength - offset,
        );
        const frame = copyTightSSRFrame(source, offset, frameBytes);
        await onFrame(frame);
        offset += frameBytes;
      }
    }
  } finally {
    if (!completed) {
      try {
        await (apply(
          readableStreamReaderCancel,
          reader,
          ["Isolated SSR rendering stopped"],
        ) as Promise<void>);
      } catch {
        // The worker request failure remains authoritative.
      }
    }
    try {
      apply(readableStreamReaderReleaseLock, reader, []);
    } catch {
      // The worker request failure remains authoritative.
    }
  }
}
