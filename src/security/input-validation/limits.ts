import { resolveInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import { assertNativeAwait } from "#veryfront/security/http/native-body-processing.ts";
import { createValidationError, VeryfrontError } from "./errors.ts";
import { DEFAULT_LIMITS, type RequestLimits } from "./types.ts";

const REQUEST_BODY_TOO_LARGE_DETAIL = "Request body exceeds size limit";
const BODY_COALESCE_BLOCK_BYTES = 64 * 1024;
const BODY_READ_YIELD_CHUNKS = 256;
const MAX_CONSECUTIVE_EMPTY_BODY_CHUNKS = 4_096;
const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const REQUEST_LIMIT_KEYS = new Set([
  "maxBodySize",
  "maxUrlLength",
  "maxHeaderSize",
  "maxFileSize",
]);
const READ_BODY_OPTION_KEYS = new Set(["signal"]);
const IntrinsicReflectApply = Reflect.apply;
const NativeRequest = Request;
const NativeHeaders = Headers;
const NativeReadableStream = ReadableStream;
const NativeWritableStream = WritableStream;
const NativeTransformStream = TransformStream;
const NativeAbortController = AbortController;
const NativePromise = Promise;
// Resolved along the prototype chain rather than read as own properties: a
// host that installs `class extends Request {}` as the global (what
// @hono/node-server's serve() does) leaves the native accessors one hop up,
// so an own-descriptor read held `undefined` and every body read here
// refused with "Request accessor bodyUsed is unavailable".
const RequestBodyGet = resolveInheritedGetter(NativeRequest.prototype, "body");
const RequestBodyUsedGet = resolveInheritedGetter(NativeRequest.prototype, "bodyUsed");
const RequestHeadersGet = resolveInheritedGetter(NativeRequest.prototype, "headers");
const RequestSignalGet = resolveInheritedGetter(NativeRequest.prototype, "signal");
const RequestUrlGet = resolveInheritedGetter(NativeRequest.prototype, "url");
const HeadersGet = NativeHeaders.prototype.get;
const ReadableStreamCancel = NativeReadableStream.prototype.cancel;
const ReadableStreamPipeTo = NativeReadableStream.prototype.pipeTo;
const ReadableStreamLockedGet = Object.getOwnPropertyDescriptor(
  NativeReadableStream.prototype,
  "locked",
)?.get;
const TransformReadableGet = Object.getOwnPropertyDescriptor(
  NativeTransformStream.prototype,
  "readable",
)!.get!;
const TransformWritableGet = Object.getOwnPropertyDescriptor(
  NativeTransformStream.prototype,
  "writable",
)!.get!;
const TransformControllerError = TransformStreamDefaultController.prototype.error;
const AbortControllerAbort = NativeAbortController.prototype.abort;
const AbortControllerSignalGet = Object.getOwnPropertyDescriptor(
  NativeAbortController.prototype,
  "signal",
)!.get!;
const PromisePrototypeThen = NativePromise.prototype.then;
// Copy, measure and decode body bytes with methods captured at load.
const TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array;
const TypedArraySet = TypedArrayPrototype.set;
const TypedArrayBufferGet = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "buffer")!.get!;
const TypedArrayByteLengthGet = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "byteLength")!
  .get!;
const TypedArrayByteOffsetGet = Object.getOwnPropertyDescriptor(TypedArrayPrototype, "byteOffset")!
  .get!;
const TextDecoderDecode = TextDecoder.prototype.decode;
const NativeUint8Array = Uint8Array;
const FunctionHasInstance = Function.prototype[Symbol.hasInstance];
const ObjectCreate = Object.create;

function byteLengthOf(bytes: Uint8Array): number {
  return IntrinsicReflectApply(TypedArrayByteLengthGet, bytes, []);
}

/** A view of `bytes` built from captured accessors rather than `subarray`. */
function byteView(bytes: Uint8Array, start: number, length: number): Uint8Array {
  return new NativeUint8Array(
    IntrinsicReflectApply(TypedArrayBufferGet, bytes, []) as ArrayBuffer,
    (IntrinsicReflectApply(TypedArrayByteOffsetGet, bytes, []) as number) + start,
    length,
  );
}

/**
 * Body bytes in a null-prototype record. Resolving a promise with the record
 * reads `then` from the record only, not from the typed array prototypes.
 */
interface BodyBytesRecord {
  readonly bytes: Uint8Array;
}

export interface ReadBodyLimitOptions {
  /** Abort the read and cancel the underlying stream when the caller deadline expires. */
  signal?: AbortSignal;
}

function readNativeRequestValue<T>(
  request: Request,
  getter: ((this: Request) => unknown) | undefined,
  name: string,
): T {
  if (!getter) throw new TypeError(`Request accessor ${name} is unavailable`);
  return IntrinsicReflectApply(getter, request, []) as T;
}

export function getNativeRequestBody(request: Request): ReadableStream<Uint8Array> | null {
  return readNativeRequestValue(request, RequestBodyGet, "body");
}

function getNativeRequestBodyUsed(request: Request): boolean {
  return readNativeRequestValue(request, RequestBodyUsedGet, "bodyUsed");
}

function getNativeRequestHeaders(request: Request): Headers {
  return readNativeRequestValue(request, RequestHeadersGet, "headers");
}

function getNativeRequestSignal(request: Request): AbortSignal {
  return readNativeRequestValue(request, RequestSignalGet, "signal");
}

function getNativeRequestUrl(request: Request): string {
  return readNativeRequestValue(request, RequestUrlGet, "url");
}

function getRequestUrlForValidation(request: Request): string {
  if (!RequestUrlGet) throw new TypeError("Request accessor url is unavailable");
  try {
    return getNativeRequestUrl(request);
  } catch {
    // Keep the lightweight request-shaped fixture accepted by this legacy
    // validation helper. Credential-bearing body reads remain native-only.
    return request.url;
  }
}

function getRequestHeadersForValidation(request: Request): Headers {
  if (!RequestHeadersGet) throw new TypeError("Request accessor headers is unavailable");
  try {
    return getNativeRequestHeaders(request);
  } catch {
    return request.headers;
  }
}

function getNativeHeader(headers: Headers, name: string): string | null {
  return IntrinsicReflectApply(HeadersGet, headers, [name]);
}

function requireByteLimit(name: string, value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function snapshotOwnOptions(
  value: unknown,
  label: string,
  allowedKeys: ReadonlySet<string>,
): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
  let prototype: object | null;
  let keys: Array<string | symbol>;
  try {
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
  } catch {
    throw new TypeError(`${label} could not be inspected safely`);
  }
  if (prototype !== null && prototype !== Object.prototype) {
    throw new TypeError(`${label} must be a plain object`);
  }

  const snapshot = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== "string" || !allowedKeys.has(key)) {
      const unsupported = typeof key === "string" ? `option: ${key}` : "symbol";
      throw new TypeError(`${label} contains an unsupported ${unsupported}`);
    }
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new TypeError(`${label}.${key} could not be inspected safely`);
    }
    if (!descriptor || !("value" in descriptor)) {
      throw new TypeError(`${label}.${key} must be an own data property`);
    }
    snapshot[key] = descriptor.value;
  }
  return Object.freeze(snapshot);
}

/** Resolve and validate every request-boundary limit before it is used. */
export function resolveRequestLimits(
  limits: RequestLimits = {},
): Required<RequestLimits> {
  const snapshot = snapshotOwnOptions(limits, "Request limits", REQUEST_LIMIT_KEYS);
  return {
    maxBodySize: requireByteLimit(
      "Request body size limit",
      snapshot.maxBodySize === undefined ? DEFAULT_LIMITS.maxBodySize : snapshot.maxBodySize,
    ),
    maxUrlLength: requireByteLimit(
      "Request URL size limit",
      snapshot.maxUrlLength === undefined ? DEFAULT_LIMITS.maxUrlLength : snapshot.maxUrlLength,
    ),
    maxHeaderSize: requireByteLimit(
      "Request header size limit",
      snapshot.maxHeaderSize === undefined ? DEFAULT_LIMITS.maxHeaderSize : snapshot.maxHeaderSize,
    ),
    maxFileSize: requireByteLimit(
      "Request file size limit",
      snapshot.maxFileSize === undefined ? DEFAULT_LIMITS.maxFileSize : snapshot.maxFileSize,
    ),
  };
}

export function isRequestBodyTooLargeError(error: unknown): error is VeryfrontError {
  return error instanceof VeryfrontError &&
    error.slug === "input-validation-failed" &&
    error.detail === REQUEST_BODY_TOO_LARGE_DETAIL;
}

export function validateRequestLimits(
  request: Request,
  limits: RequestLimits = {},
): Required<RequestLimits> {
  const resolved = resolveRequestLimits(limits);
  const { maxUrlLength, maxBodySize, maxHeaderSize } = resolved;

  validateUrlLength(getRequestUrlForValidation(request), maxUrlLength);
  validateContentLength(request, maxBodySize);
  validateHeaderSize(request, maxHeaderSize);
  return resolved;
}

function validateUrlLength(url: string, maxLength: number): void {
  const actualLength = textEncoder.encode(url).byteLength;
  if (actualLength <= maxLength) return;

  throw createValidationError("URL too long", {
    maxLength,
    actualLength,
  });
}

function validateContentLength(request: Request, maxSize: number): void {
  const contentLength = getNativeHeader(
    getRequestHeadersForValidation(request),
    "content-length",
  );
  if (contentLength === null) return;

  const size = parseContentLength(contentLength);
  if (size <= maxSize) return;

  throw createValidationError("Request body too large", {
    maxSize,
    actualSize: size,
  });
}

function parseContentLength(contentLength: string): number {
  if (!/^\d+$/.test(contentLength)) {
    throw createValidationError("Invalid Content-Length header");
  }

  const parsed = Number(contentLength);
  if (!Number.isSafeInteger(parsed)) {
    throw createValidationError("Invalid Content-Length header");
  }
  return parsed;
}

function createBodyTooLargeError(
  maxSize: number,
  actualSize: number,
  source: "content-length" | "stream",
): VeryfrontError {
  return createValidationError(REQUEST_BODY_TOO_LARGE_DETAIL, {
    maxSize,
    actualSize,
    source,
    ...(source === "content-length" ? { contentLength: actualSize } : { bytesRead: actualSize }),
  });
}

function cancelBody(
  body: ReadableStream<Uint8Array> | null,
  reason: unknown,
): void {
  if (!body) return;
  if (ReadableStreamLockedGet && IntrinsicReflectApply(ReadableStreamLockedGet, body, [])) return;
  if (!ReadableStreamCancel) return;
  try {
    void IntrinsicReflectApply(ReadableStreamCancel, body, [reason]).catch(() => undefined);
  } catch {
    // Cancellation is best effort. A hostile or broken stream must not keep
    // the caller waiting after the body has already been rejected.
  }
}

/** Attach handlers with the captured `then`, so a replaced method is never called. */
function observeSettlement(
  promise: Promise<unknown>,
  onFulfilled: () => void,
  onRejected: (reason: unknown) => void,
): void {
  void IntrinsicReflectApply(PromisePrototypeThen, promise, [onFulfilled, onRejected]);
}

function yieldToTaskQueue(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function validateHeaderSize(request: Request, maxSize: number): void {
  let headerSize = 0;

  for (const [key, value] of getRequestHeadersForValidation(request)) {
    headerSize += textEncoder.encode(key).byteLength +
      textEncoder.encode(value).byteLength +
      4; // ": " and "\r\n"
    if (headerSize > maxSize) break;
  }

  if (headerSize <= maxSize) return;

  throw createValidationError("Headers too large", {
    maxSize,
    actualSize: headerSize,
  });
}

export function validateContentType(request: Request, expected: string | string[]): void {
  const allowed = Array.isArray(expected) ? expected : [expected];
  const label = allowed.join(" or ");
  const contentType = getNativeHeader(
    getRequestHeadersForValidation(request),
    "content-type",
  );
  if (!contentType) {
    throw createValidationError(`Missing Content-Type header, expected ${label}`);
  }
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!allowed.includes(mediaType)) {
    throw createValidationError(`Invalid Content-Type: expected ${label}`, {
      expected: allowed,
      actual: contentType,
    });
  }
}

export async function readBodyWithLimit(
  request: Request,
  maxSize: number = DEFAULT_LIMITS.maxBodySize,
  options: ReadBodyLimitOptions = {},
): Promise<string> {
  const record = await readBodyBytesRecord(request, maxSize, options);
  return IntrinsicReflectApply(TextDecoderDecode, fatalUtf8Decoder, [record.bytes]);
}

/**
 * Read a request body without accepting more than the configured byte limit.
 *
 * Content-Length is an early rejection hint only. The streamed byte count is
 * always authoritative, which also bounds chunked and dishonest requests.
 * Tiny transport chunks are coalesced into fixed-size blocks so chunk metadata
 * cannot grow independently of the byte limit.
 */
export async function readBodyBytesWithLimit(
  request: Request,
  maxSize: number = DEFAULT_LIMITS.maxBodySize,
  options: ReadBodyLimitOptions = {},
): Promise<Uint8Array> {
  return (await readBodyBytesRecord(request, maxSize, options)).bytes;
}

async function readBodyBytesRecord(
  request: Request,
  maxSize: number,
  options: ReadBodyLimitOptions,
): Promise<BodyBytesRecord> {
  const optionSnapshot = snapshotOwnOptions(
    options,
    "Request body read options",
    READ_BODY_OPTION_KEYS,
  );
  validateReadOptions();

  const requestHeaders = getNativeRequestHeaders(request);
  const requestBody = getNativeRequestBody(request);
  const requestSignal = getNativeRequestSignal(request);
  const contentLength = getNativeHeader(requestHeaders, "content-length");
  validateDeclaredSize();

  if (!requestBody) throw createValidationError("No request body");

  // Null prototype: index writes never reach inherited setters.
  const blocks = ObjectCreate(null) as Record<number, Uint8Array>;
  let blockCount = 0;
  let currentBlock: Uint8Array | null = null;
  let currentBlockLength = 0;
  let allocatedCapacity = 0;
  let totalSize = 0;
  let chunksSinceYield = 0;
  let consecutiveEmptyChunks = 0;
  let failed = false;
  let failure: unknown;
  let wake: (() => void) | undefined;
  // The body pipes into a private transform for the whole read, so the body
  // stays locked until the read ends. A second pipe carries chunks from the
  // transform to the sink; it stops after each batch of chunks so timers can
  // run, and the transform's backpressure holds the body pipe meanwhile.
  let transformController: TransformStreamDefaultController<Uint8Array> | undefined;
  let bodyPipeSettled = false;
  // Aborting the body pipe after erroring the transform stops it reading at once.
  const bodyPipeAbort = new NativeAbortController();
  let batchAbort: AbortController | undefined;
  let batchSettled = true;
  let completed = false;
  const pauseReason = ObjectCreate(null) as object;
  const optionSignal = optionSnapshot.signal as AbortSignal | undefined;
  const signal = optionSignal && optionSignal !== requestSignal
    ? AbortSignal.any([requestSignal, optionSignal])
    : requestSignal;
  const abort = (): void => {
    failRead(signal?.reason ?? new DOMException("The operation was aborted", "AbortError"));
  };

  function notify(): void {
    const resolve = wake;
    wake = undefined;
    resolve?.();
  }
  function waitForProgress(): Promise<void> {
    return new NativePromise<void>((resolve) => {
      wake = resolve;
    });
  }
  /**
   * Record the first failure, error the transform and abort the body pipe.
   * Both pipes then stop without waiting for the body stream, and the body
   * pipe releases the body, which the read loop then cancels.
   */
  function failRead(error: unknown): void {
    if (failed) return;
    failed = true;
    failure = error;
    try {
      if (transformController) {
        IntrinsicReflectApply(TransformControllerError, transformController, [error]);
      }
      IntrinsicReflectApply(AbortControllerAbort, bodyPipeAbort, [error]);
    } catch {
      // The rejection reason remains authoritative if stopping the pipes fails.
    }
    notify();
  }

  function validateReadOptions(): void {
    if (optionSnapshot.signal !== undefined && !(optionSnapshot.signal instanceof AbortSignal)) {
      throw new TypeError("Request body read options.signal must be an AbortSignal");
    }
    requireByteLimit("Request body size limit", maxSize);
    if (getNativeRequestBodyUsed(request)) {
      throw createValidationError("Request body has already been consumed");
    }
  }
  function validateDeclaredSize(): void {
    if (contentLength !== null) {
      let declaredSize: number;
      try {
        declaredSize = parseContentLength(contentLength);
      } catch (error) {
        cancelBody(requestBody, error);
        throw error;
      }
      if (declaredSize > maxSize) {
        const error = createBodyTooLargeError(maxSize, declaredSize, "content-length");
        cancelBody(requestBody, error);
        throw error;
      }
    }
  }
  function validateChunk(value: Uint8Array): number {
    if (!IntrinsicReflectApply(FunctionHasInstance, NativeUint8Array, [value])) {
      const error = createValidationError(
        "Request body stream produced a non-byte chunk",
      );
      throw error;
    }
    const valueByteLength = byteLengthOf(value);

    if (valueByteLength > maxSize - totalSize) {
      const actualSize = totalSize + valueByteLength;
      const error = createBodyTooLargeError(maxSize, actualSize, "stream");
      throw error;
    }

    chunksSinceYield++;
    if (valueByteLength === 0) {
      consecutiveEmptyChunks++;
      if (consecutiveEmptyChunks > MAX_CONSECUTIVE_EMPTY_BODY_CHUNKS) {
        const error = createValidationError(
          "Request body stream made no progress",
          { consecutiveEmptyChunks },
        );
        throw error;
      }
    } else {
      consecutiveEmptyChunks = 0;
    }

    return valueByteLength;
  }
  function appendChunk(value: Uint8Array, valueByteLength: number): void {
    totalSize += valueByteLength;
    let valueOffset = 0;
    while (valueOffset < valueByteLength) {
      if (currentBlock === null) {
        const nextCapacity = Math.min(
          BODY_COALESCE_BLOCK_BYTES,
          maxSize - allocatedCapacity,
        );
        currentBlock = new NativeUint8Array(nextCapacity);
        allocatedCapacity += nextCapacity;
      }

      const copyLength = Math.min(
        byteLengthOf(currentBlock) - currentBlockLength,
        valueByteLength - valueOffset,
      );
      IntrinsicReflectApply(TypedArraySet, currentBlock, [
        byteView(value, valueOffset, copyLength),
        currentBlockLength,
      ]);
      currentBlockLength += copyLength;
      valueOffset += copyLength;

      if (currentBlockLength === byteLengthOf(currentBlock)) {
        blocks[blockCount++] = currentBlock;
        currentBlock = null;
        currentBlockLength = 0;
      }
    }
  }
  function combineBlocks(): BodyBytesRecord {
    const combined = new NativeUint8Array(totalSize);
    let offset = 0;

    for (let index = 0; index < blockCount; index++) {
      const block = blocks[index]!;
      IntrinsicReflectApply(TypedArraySet, combined, [block, offset]);
      offset += byteLengthOf(block);
    }
    if (currentBlock !== null && currentBlockLength > 0) {
      IntrinsicReflectApply(TypedArraySet, combined, [
        byteView(currentBlock, 0, currentBlockLength),
        offset,
      ]);
    }

    const record = ObjectCreate(null) as { bytes: Uint8Array };
    record.bytes = combined;
    return record;
  }
  /**
   * Validate and copy each chunk as the batch pipe writes it.
   *
   * The sink has no `write`; each chunk reaches only the queuing strategy
   * `size`. Runtimes call `size` with the chunk directly, without settling a
   * promise with it or iterating an array that holds it, and the chunk is
   * never read back out. No replaceable member sees a body chunk.
   */
  function acceptChunk(value: Uint8Array): number {
    if (failed) throw failure;
    try {
      const valueByteLength = validateChunk(value);
      if (valueByteLength > 0) appendChunk(value, valueByteLength);
    } catch (error) {
      failRead(error);
      throw error;
    }
    // Stop the batch here, while its pipe is writing this chunk and has no
    // read pending, so the pipe settles without waiting for another chunk.
    if (chunksSinceYield >= BODY_READ_YIELD_CHUNKS) abortBatch();
    return 1;
  }
  function abortBatch(): void {
    if (batchSettled || !batchAbort) return;
    try {
      IntrinsicReflectApply(AbortControllerAbort, batchAbort, [pauseReason]);
    } catch (error) {
      failRead(error);
    }
  }

  // Null prototypes: stream setup never reads inherited transformer, sink,
  // strategy or pipe options. An omitted strategy would be read from an
  // ordinary dictionary, so an inherited `size` could receive every chunk.
  function createStrategy(size: (chunk: Uint8Array) => number): QueuingStrategy<Uint8Array> {
    const strategy = ObjectCreate(null) as QueuingStrategy<Uint8Array>;
    strategy.highWaterMark = 1;
    strategy.size = size;
    return strategy;
  }
  function createPipeOptions(signal?: AbortSignal): StreamPipeOptions {
    const options = ObjectCreate(null) as StreamPipeOptions;
    // A pipe never cancels its source: a body cancel hook that never settles
    // would keep the body locked. The read cancels the body once released.
    options.preventAbort = true;
    options.preventCancel = true;
    options.preventClose = false;
    if (signal) options.signal = signal;
    return options;
  }
  const countChunk = (): number => 1;

  function startBatch(source: ReadableStream<Uint8Array>, sink: WritableStream<Uint8Array>): void {
    const controller = new NativeAbortController();
    batchAbort = controller;
    batchSettled = false;
    const pipe = IntrinsicReflectApply(ReadableStreamPipeTo, source, [
      sink,
      createPipeOptions(IntrinsicReflectApply(AbortControllerSignalGet, controller, [])),
    ]) as Promise<void>;
    observeSettlement(pipe, () => {
      completed = true;
      batchSettled = true;
      notify();
    }, (error) => {
      batchSettled = true;
      if (error !== pauseReason) failRead(error);
      notify();
    });
  }

  try {
    // Checked before the first await of this read and of every caller awaiting it.
    assertNativeAwait();
  } catch (error) {
    cancelBody(requestBody, error);
    throw error;
  }

  const transformer = ObjectCreate(null) as Transformer<Uint8Array, Uint8Array>;
  transformer.start = (controller) => {
    transformController = controller;
  };
  const transform = new NativeTransformStream<Uint8Array, Uint8Array>(
    transformer,
    createStrategy(countChunk),
    createStrategy(countChunk),
  );
  const batchSource = IntrinsicReflectApply(TransformReadableGet, transform, []) as ReadableStream<
    Uint8Array
  >;
  const sink = new NativeWritableStream<Uint8Array>(
    ObjectCreate(null) as UnderlyingSink<Uint8Array>,
    createStrategy(acceptChunk),
  );
  const bodyPipe = IntrinsicReflectApply(ReadableStreamPipeTo, requestBody, [
    IntrinsicReflectApply(TransformWritableGet, transform, []),
    createPipeOptions(IntrinsicReflectApply(AbortControllerSignalGet, bodyPipeAbort, [])),
  ]) as Promise<void>;
  const bodyPipeSettledHandler = (): void => {
    bodyPipeSettled = true;
    notify();
  };
  observeSettlement(bodyPipe, bodyPipeSettledHandler, (error) => {
    failRead(error);
    bodyPipeSettledHandler();
  });

  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });

  try {
    while (!failed) {
      startBatch(batchSource, sink);
      while (!batchSettled && !failed) await waitForProgress();
      if (failed || completed) break;
      // A synchronously produced stream can otherwise monopolize the
      // microtask queue and prevent its own abort/deadline timer from firing.
      chunksSinceYield = 0;
      await yieldToTaskQueue();
    }
    if (failed) {
      while (!bodyPipeSettled || !batchSettled) await waitForProgress();
      cancelBody(requestBody, failure);
      throw failure;
    }
  } finally {
    signal?.removeEventListener("abort", abort);
  }

  return combineBlocks();
}
