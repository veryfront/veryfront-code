/**
 * Runs a project's root middleware in its project worker and keeps the rest of
 * the request in the server: the bodies, the handlers behind `next()`, and the
 * response.
 *
 * @module server/runtime-handler/worker-middleware
 */

import { INVALID_ARGUMENT, TIMEOUT_ERROR } from "#veryfront/errors";
import {
  getMiddlewareReadSchema,
  getWorkerMiddlewareResultSchema,
  MAX_MIDDLEWARE_BODY_BYTES,
  MAX_MIDDLEWARE_CHUNK_BYTES,
  MIDDLEWARE_NEXT_SERVICE,
  MIDDLEWARE_READ_SERVICE,
  MIDDLEWARE_WRITE_SERVICE,
  type MiddlewareNextResult,
  type WorkerMiddlewareInput,
  type WorkerMiddlewareResult,
} from "#veryfront/middleware/worker-middleware-protocol.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";
import {
  createApplicationRequest,
  createApplicationRequestHeaders,
} from "#veryfront/security/http/application-request.ts";
import type { WorkerHostServices } from "#veryfront/security/sandbox/worker-types.ts";
import {
  isReportedByProjectWork,
  type RunProjectWork,
} from "../handlers/request/api/project-work-runner.ts";

/** How long middleware may run, without the time `next()` takes. */
export const MIDDLEWARE_TIMEOUT_MS = 30_000;
/** Ends a request whose handler never answers `next()`. Handlers have limits of their own. */
const MIDDLEWARE_REQUEST_TIMEOUT_MS = 30 * 60_000;

/** What the worker throws when a call to the server failed. */
const HOST_CALL_FAILED = "Host service call failed";

/** The worker gave no answer, so nothing decided whether the request may continue. */
export class ProjectMiddlewareUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The project's middleware gave no answer", { cause });
    this.name = "ProjectMiddlewareUnavailableError";
  }
}

export interface WorkerMiddlewareOptions {
  run: RunProjectWork;
  sourceFile: string;
  request: Request;
  denyHeaders?: readonly string[];
  identity: ApplicationIdentity | null;
  next: () => Promise<Response | undefined>;
  timeoutMs?: number;
}

/** Aborts once middleware itself has run for `limitMs`. */
class MiddlewareClock {
  readonly #abort = new AbortController();
  #leftMs: number;
  #startedAt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(limitMs: number) {
    this.#leftMs = limitMs;
    this.start();
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  start(): void {
    if (this.#timer !== undefined) return;
    this.#startedAt = performance.now();
    this.#timer = setTimeout(
      () =>
        this.#abort.abort(TIMEOUT_ERROR.create({ detail: "The project's middleware timed out" })),
      Math.max(0, this.#leftMs),
    );
  }

  stop(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#leftMs -= performance.now() - this.#startedAt;
  }
}

/** Reads a body for the worker, in chunks and up to the limit. */
class BodyForWorker {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #rest = new Uint8Array();
  #total = 0;

  constructor(body: ReadableStream<Uint8Array>) {
    this.#reader = body.getReader();
  }

  async read(): Promise<Uint8Array | null> {
    while (this.#rest.byteLength === 0) {
      const next = await this.#reader.read();
      if (next.done) return null;
      this.#total += next.value.byteLength;
      if (this.#total > MAX_MIDDLEWARE_BODY_BYTES) {
        this.cancel();
        throw INVALID_ARGUMENT.create({
          detail: `Middleware can read at most ${MAX_MIDDLEWARE_BODY_BYTES} bytes of a body`,
        });
      }
      this.#rest = new Uint8Array(next.value);
    }
    const chunk = this.#rest.slice(0, MAX_MIDDLEWARE_CHUNK_BYTES);
    this.#rest = this.#rest.subarray(chunk.byteLength);
    return chunk;
  }

  cancel(): void {
    this.#reader.cancel().catch(() => {});
  }
}

/** The server's side of one middleware request. */
class MiddlewareRequest {
  readonly #options: WorkerMiddlewareOptions;
  readonly #clock: MiddlewareClock;
  readonly #written: Uint8Array[] = [];
  #writtenBytes = 0;
  #requestBody: BodyForWorker | undefined;
  #responseBody: BodyForWorker | undefined;
  #nextCalled = false;
  #ended = false;
  #response: Response | undefined;
  #nextFailure: { error: unknown } | undefined;

  constructor(options: WorkerMiddlewareOptions, clock: MiddlewareClock) {
    this.#options = options;
    this.#clock = clock;
  }

  /** What a handler behind `next()` threw, if it did. */
  get nextFailure(): { error: unknown } | undefined {
    return this.#nextFailure;
  }

  createServices(): WorkerHostServices {
    // A service runs from a worker message, outside the request's async context.
    const runInRequestContext = AsyncLocalStorage.snapshot();
    return {
      [MIDDLEWARE_NEXT_SERVICE]: () => runInRequestContext(() => this.#next()),
      [MIDDLEWARE_READ_SERVICE]: (source) => runInRequestContext(() => this.#read(source)),
      [MIDDLEWARE_WRITE_SERVICE]: (chunk) => Promise.resolve(this.#write(chunk)),
    };
  }

  async #next(): Promise<MiddlewareNextResult> {
    if (this.#nextCalled || this.#ended) {
      throw INVALID_ARGUMENT.create({ detail: "next() can be called once" });
    }
    this.#nextCalled = true;
    this.#clock.stop();
    try {
      const response = await this.#options.next();
      if (this.#ended) {
        response?.body?.cancel().catch(() => {});
        return null;
      }
      this.#response = response;
      return response
        ? {
          status: response.status,
          statusText: response.statusText,
          headers: [...response.headers] as [string, string][],
          hasBody: response.body !== null,
        }
        : null;
    } catch (error) {
      this.#nextFailure = { error };
      throw error;
    } finally {
      if (!this.#ended) this.#clock.start();
    }
  }

  async #read(source: unknown): Promise<Uint8Array | null> {
    if (this.#ended) throw INVALID_ARGUMENT.create({ detail: "The request has ended" });
    return getMiddlewareReadSchema().parse(source) === "request"
      ? await this.#openRequestBody().read()
      : await this.#openResponseBody().read();
  }

  #openRequestBody(): BodyForWorker {
    if (this.#requestBody) return this.#requestBody;
    // Copied only now, so that a body nobody reads here is never held in memory.
    if (this.#nextCalled) {
      throw INVALID_ARGUMENT.create({
        detail: "Middleware must start reading the request body before it calls next()",
      });
    }
    const { body } = createApplicationRequest(this.#options.request);
    if (!body) throw INVALID_ARGUMENT.create({ detail: "The request has no body" });
    return this.#requestBody = new BodyForWorker(body);
  }

  #openResponseBody(): BodyForWorker {
    if (this.#responseBody) return this.#responseBody;
    const body = this.#response?.body;
    if (!body) throw INVALID_ARGUMENT.create({ detail: "The response has no body" });
    return this.#responseBody = new BodyForWorker(body);
  }

  #write(chunk: unknown): null {
    if (this.#ended || !(chunk instanceof Uint8Array)) {
      throw INVALID_ARGUMENT.create({ detail: "Invalid middleware body" });
    }
    this.#writtenBytes += chunk.byteLength;
    if (this.#writtenBytes > MAX_MIDDLEWARE_BODY_BYTES) {
      throw INVALID_ARGUMENT.create({ detail: "The middleware's body is too large" });
    }
    this.#written.push(chunk);
    return null;
  }

  /** Build the response from what the worker answered. */
  respond(result: WorkerMiddlewareResult): Response | undefined {
    if (result === null) return undefined;
    const { status, statusText } = result;
    const init = { status, statusText, headers: result.headers as [string, string][] };
    if (result.body === "none") return new Response(null, init);
    if (result.body === "written") {
      return new Response(new Blob(this.#written as BlobPart[]).stream(), init);
    }
    const response = this.#response;
    if (!response?.body || this.#responseBody) {
      throw new TypeError("Middleware returned a body the server lacks");
    }
    this.#response = undefined;
    return isSameHead(response, init) ? response : new Response(response.body, init);
  }

  /** Release what the response does not use. */
  end(): void {
    this.#ended = true;
    this.#clock.stop();
    this.#requestBody?.cancel();
    if (this.#responseBody) this.#responseBody.cancel();
    else this.#response?.body?.cancel().catch(() => {});
  }
}

function isSameHead(
  response: Response,
  head: { status: number; statusText: string; headers: [string, string][] },
): boolean {
  return response.status === head.status && response.statusText === head.statusText &&
    JSON.stringify([...response.headers]) === JSON.stringify(head.headers);
}

/**
 * Run the project's middleware for one request. Throws
 * {@link ProjectMiddlewareUnavailableError} when the worker gave no answer.
 */
export async function runMiddlewareInWorker(
  options: WorkerMiddlewareOptions,
): Promise<Response | undefined> {
  const { request, run, sourceFile, identity, denyHeaders } = options;
  const clock = new MiddlewareClock(options.timeoutMs ?? MIDDLEWARE_TIMEOUT_MS);
  const state = new MiddlewareRequest(options, clock);
  const input: WorkerMiddlewareInput = {
    sourceFile,
    url: request.url,
    method: request.method,
    headers: [...createApplicationRequestHeaders(request.headers, { denyHeaders })] as [
      string,
      string,
    ][],
    hasBody: request.body !== null,
    identity,
  };
  try {
    let output: unknown;
    try {
      output = await run(input, {
        timeoutMs: MIDDLEWARE_REQUEST_TIMEOUT_MS,
        signal: AbortSignal.any([request.signal, clock.signal]),
        hostServices: state.createServices(),
      });
    } catch (error) {
      if (request.signal.aborted) throw error;
      if (!isReportedByProjectWork(error)) throw new ProjectMiddlewareUnavailableError(error);
      // The worker knows only that the call failed. The server has the reason.
      const { nextFailure } = state;
      throw nextFailure && error.message === HOST_CALL_FAILED ? nextFailure.error : error;
    }
    const result = getWorkerMiddlewareResultSchema().safeParse(output);
    if (!result.success) {
      throw new TypeError("The project's middleware gave an invalid answer");
    }
    return state.respond(result.data);
  } finally {
    state.end();
  }
}
