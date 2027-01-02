import { resolveInheritedGetter } from "#veryfront/platform/compat/primordials/accessor.ts";
import {
  type HostAgentHandoff,
  takeHostAgentHandoff,
} from "#veryfront/agent/ag-ui/host-agent-handoff.ts";
import {
  prepareRouteResponseTransfer,
  serializeRouteResponse,
  type StreamedRouteResponse,
} from "#veryfront/routing/api/response-normalization.ts";
import { copyUint8Array } from "./worker-request-fields.ts";
import { byteLengthOf } from "./worker-request-validation.ts";
import {
  MAX_WORKER_BODY_BYTES,
  type SerializedResponse,
  type WorkerAgentHandoffResponse,
} from "./worker-types.ts";

const apply = Reflect.apply;
const NativeError = Error;
const NativeRequest = Request;
const NativeResponse = Response;
const NativeSet = Set;
const NativeUint8Array = Uint8Array;
const setBytes = NativeUint8Array.prototype.set;
const readableStreamGetReader = ReadableStream.prototype.getReader;
const readableStreamReaderCancel = ReadableStreamDefaultReader.prototype.cancel;
const readableStreamReaderRead = ReadableStreamDefaultReader.prototype.read;
const readableStreamReaderReleaseLock = ReadableStreamDefaultReader.prototype.releaseLock;
const requestUrlGetter = resolveInheritedGetter(NativeRequest.prototype, "url");
const requestMethodGetter = resolveInheritedGetter(NativeRequest.prototype, "method");
const requestHeadersGetter = resolveInheritedGetter(NativeRequest.prototype, "headers");
const requestBodyGetter = resolveInheritedGetter(NativeRequest.prototype, "body");
const headersForEach = Headers.prototype.forEach;
const arrayPush = Array.prototype.push;
const setHas = Set.prototype.has;
const NULL_BODY_STATUSES = new NativeSet([101, 103, 204, 205, 304]);
const jsonStringify = JSON.stringify;

function createWorkerResponse(
  body: BodyInit | null | undefined,
  contentType: string,
  init?: ResponseInit,
): Response {
  const status = init?.status;
  const responseBody = status !== undefined &&
      apply(setHas, NULL_BODY_STATUSES, [status])
    ? null
    : body;

  return new NativeResponse(responseBody, {
    ...init,
    headers: {
      "Content-Type": contentType,
      ...init?.headers,
    },
  });
}

export function createWorkerJsonResponse(data: unknown, init?: ResponseInit): Response {
  return createWorkerResponse(jsonStringify(data), "application/json", init);
}

export function createWorkerTextResponse(data: string, init?: ResponseInit): Response {
  return createWorkerResponse(data, "text/plain", init);
}

export async function serializeResponse(
  response: unknown,
  requestMethod?: string,
): Promise<SerializedResponse> {
  return await serializeRouteResponse(response, requestMethod);
}

/** An agent request the route handed back to the host, ready to post. */
type SerializedAgentHandoff = Pick<
  WorkerAgentHandoffResponse,
  "agentId" | "request" | "context" | "beforeStream"
>;

/** What a route invocation produced: a response, whole or to stream, or an agent handoff. */
export type RouteOutcome =
  | { kind: "response"; response: SerializedResponse }
  | { kind: "stream"; streamed: StreamedRouteResponse }
  | { kind: "handoff"; handoff: SerializedAgentHandoff };

async function readHandoffRequestBody(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = apply(readableStreamGetReader, stream, []) as ReadableStreamDefaultReader<
    Uint8Array
  >;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await apply(readableStreamReaderRead, reader, []) as ReadableStreamReadResult<
        Uint8Array
      >;
      if (result.done) break;
      const chunk = copyUint8Array(result.value, "agent handoff body", MAX_WORKER_BODY_BYTES);
      total += byteLengthOf(chunk);
      if (total > MAX_WORKER_BODY_BYTES) {
        throw new NativeError("Agent request body exceeds the worker limit");
      }
      apply(arrayPush, chunks, [chunk]);
    }
  } catch (error) {
    try {
      await apply(readableStreamReaderCancel, reader, [error]);
    } catch (cancelError) {
      // The read failure is the outcome; a failed cancel adds nothing to it.
      void cancelError;
    }
    throw error;
  } finally {
    apply(readableStreamReaderReleaseLock, reader, []);
  }

  const body = new NativeUint8Array(total);
  let offset = 0;
  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index]!;
    apply(setBytes, body, [chunk, offset]);
    offset += byteLengthOf(chunk);
  }
  return body;
}

async function serializeAgentHandoff(
  handoff: HostAgentHandoff,
): Promise<SerializedAgentHandoff> {
  if (
    !requestUrlGetter || !requestMethodGetter || !requestHeadersGetter || !requestBodyGetter
  ) {
    throw new NativeError("Request accessors are unavailable");
  }
  const request = handoff.request;
  const headers: [string, string][] = [];
  apply(headersForEach, apply(requestHeadersGetter, request, []), [
    (value: string, name: string) => {
      apply(arrayPush, headers, [[name, value]]);
    },
  ]);
  const stream = apply(requestBodyGetter, request, []) as ReadableStream<Uint8Array> | null;
  return {
    ...(handoff.agentId === undefined ? {} : { agentId: handoff.agentId }),
    request: {
      url: apply(requestUrlGetter, request, []) as string,
      method: apply(requestMethodGetter, request, []) as string,
      headers,
      body: stream === null ? null : await readHandoffRequestBody(stream),
    },
    ...(handoff.context === undefined ? {} : { context: handoff.context }),
    ...(handoff.beforeStream === undefined ? {} : { beforeStream: handoff.beforeStream }),
  };
}

/**
 * Serialize what a route returned. The AG-UI handler's placeholder for an
 * agent this worker cannot resolve becomes a handoff to the host instead.
 */
export async function settleRouteResponse(
  response: unknown,
  requestMethod: string,
): Promise<RouteOutcome> {
  const handoff = takeHostAgentHandoff(response);
  if (handoff) return { kind: "handoff", handoff: await serializeAgentHandoff(handoff) };
  const transfer = await prepareRouteResponseTransfer(response, requestMethod);
  return transfer.streamed
    ? { kind: "stream", streamed: transfer.streamed }
    : { kind: "response", response: transfer.buffered };
}
