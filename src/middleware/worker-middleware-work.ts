/**
 * Middleware handler of a project worker: runs the project's root middleware
 * for one request.
 *
 * @module middleware/worker-middleware-work
 */

import { INVALID_ARGUMENT } from "#veryfront/errors";
import { ensureBuiltinSchemaValidator } from "#veryfront/extensions/builtin-schema-validator.ts";
import type { ApplicationIdentity } from "#veryfront/security/application-auth/types.ts";
import type { ProjectWorkHandler } from "#veryfront/security/sandbox/project-work-handler.ts";
import { callWorkerHost } from "#veryfront/security/sandbox/worker-host-call.ts";
import { getProjectEnvSnapshot } from "#veryfront/server/project-env/storage.ts";
import { MiddlewareContext, ORIGINAL_URL_KEY } from "./core/context.ts";
import { composeProjectMiddleware } from "./core/pipeline/composer.ts";
import { MiddlewarePipeline } from "./core/pipeline/index.ts";
import { normalizeMiddlewareExport } from "./module-export.ts";
import {
  getMiddlewareNextResultSchema,
  getWorkerMiddlewareInputSchema,
  MAX_MIDDLEWARE_BODY_BYTES,
  MAX_MIDDLEWARE_CHUNK_BYTES,
  MIDDLEWARE_NEXT_SERVICE,
  MIDDLEWARE_READ_SERVICE,
  MIDDLEWARE_WRITE_SERVICE,
  type MiddlewareBodySource,
  type WorkerMiddlewareInput,
  type WorkerMiddlewareResult,
} from "./worker-middleware-protocol.ts";

// Project modules define schemas while they are evaluated. The worker loads this
// handler first, so the validator is there for them.
ensureBuiltinSchemaValidator();

interface ServerBody {
  readonly stream: ReadableStream<Uint8Array>;
  /** Whether anything asked for the bytes, so that the server no longer has them all. */
  readonly read: () => boolean;
}

/** A body the server holds. Its bytes cross only when something reads them. */
function openServerBody(source: MiddlewareBodySource): ServerBody {
  let read = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      read = true;
      const chunk = await callWorkerHost(MIDDLEWARE_READ_SERVICE, source);
      if (chunk instanceof Uint8Array) controller.enqueue(chunk);
      else controller.close();
    },
  }, { highWaterMark: 0 });
  return { stream, read: () => read };
}

function createRequest(input: WorkerMiddlewareInput, signal: AbortSignal): Request {
  const init: RequestInit & { duplex?: "half" } = {
    method: input.method,
    headers: input.headers as [string, string][],
    signal,
  };
  if (input.hasBody) {
    init.body = openServerBody("request").stream;
    init.duplex = "half";
  }
  return new Request(input.url, init);
}

async function sendBody(body: ReadableStream<Uint8Array>): Promise<void> {
  let total = 0;
  const reader = body.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    const bytes: unknown = next.value;
    if (!(bytes instanceof Uint8Array)) {
      await reader.cancel().catch(() => {});
      throw new TypeError("A body stream of middleware must hold Uint8Array chunks");
    }
    total += bytes.byteLength;
    if (total > MAX_MIDDLEWARE_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new TypeError(
        `Middleware returned a body of more than ${MAX_MIDDLEWARE_BODY_BYTES} bytes`,
      );
    }
    for (let start = 0; start < bytes.byteLength; start += MAX_MIDDLEWARE_CHUNK_BYTES) {
      await callWorkerHost(
        MIDDLEWARE_WRITE_SERVICE,
        // A copy: the view may cover part of a larger buffer.
        bytes.slice(start, start + MAX_MIDDLEWARE_CHUNK_BYTES),
      );
    }
  }
}

/** Handle one middleware work request inside the project worker. */
export const runWorkerMiddleware: ProjectWorkHandler = async (
  { module, input, signal },
): Promise<WorkerMiddlewareResult> => {
  const parsed = getWorkerMiddlewareInputSchema().safeParse(input);
  if (!parsed.success) throw INVALID_ARGUMENT.create({ detail: "Invalid middleware request" });
  const work = parsed.data;

  const pipeline = new MiddlewarePipeline();
  for (const handler of normalizeMiddlewareExport(module, true, work.sourceFile)) {
    pipeline.use(handler);
  }

  let nextBody: ServerBody | undefined;
  let matched = false;
  const next = async (): Promise<Response | undefined> => {
    const result = getMiddlewareNextResultSchema().parse(
      await callWorkerHost(MIDDLEWARE_NEXT_SERVICE, matched),
    );
    if (result === null) return undefined;
    const { hasBody, headers, ...status } = result;
    const init = { ...status, headers: headers as [string, string][] };
    nextBody = hasBody ? openServerBody("response") : undefined;
    return new Response(nextBody?.stream ?? null, init);
  };

  const context = new MiddlewareContext(
    createRequest(work, signal),
    getProjectEnvSnapshot() ?? {},
    undefined,
    (work.identity ?? null) as ApplicationIdentity | null,
  );
  if (work.originalUrl !== undefined) context.set(ORIGINAL_URL_KEY, work.originalUrl);
  const response = await composeProjectMiddleware(pipeline.compose(), () => {
    matched = true;
  })(context, next);
  if (response === undefined) return null;
  if (!(response instanceof Response)) {
    throw new TypeError("Middleware must return a Response or nothing");
  }

  const head = {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers] as [string, string][],
  };
  if (response.body === null) return { ...head, body: "none" };
  if (nextBody && response.body === nextBody.stream && !nextBody.read()) {
    return { ...head, body: "next" };
  }
  await sendBody(response.body);
  return { ...head, body: "written" };
};
