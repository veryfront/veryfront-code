/**
 * Protocol between the server and the middleware handler of a project worker.
 *
 * The worker runs the project's middleware. The server keeps the request, runs
 * what `next()` stands for, and sends the response. A body crosses to the
 * worker only while middleware reads it, and back only when middleware returns
 * another one, so a body that is passed on never leaves the server.
 *
 * @module middleware/worker-middleware-protocol
 */

import type { InferSchema } from "#veryfront/extensions/schema/index.ts";
import { defineSchema } from "#veryfront/schemas/index.ts";

/**
 * Host service behind `next()`. A boolean payload says whether middleware matched
 * (null from older workers means matched). Answers with a response head, or null.
 */
export const MIDDLEWARE_NEXT_SERVICE = "middleware-next";
/** Host service that returns the next bytes of a body the server holds, or null at its end. */
export const MIDDLEWARE_READ_SERVICE = "middleware-read";
/** Host service that takes the next bytes of a body the middleware returns. */
export const MIDDLEWARE_WRITE_SERVICE = "middleware-write";

/** Bytes of one body middleware may read, and of one it may return (10 MiB). */
export const MAX_MIDDLEWARE_BODY_BYTES = 10 * 1024 * 1024;
/** Bytes one host call carries. */
export const MAX_MIDDLEWARE_CHUNK_BYTES = 1024 * 1024;

const getHeadersSchema = defineSchema((v) => v.array(v.tuple([v.string(), v.string()])));

export const getWorkerMiddlewareInputSchema = defineSchema((v) =>
  v.object({
    /** File name for messages about the module's exports. */
    sourceFile: v.string().min(1).max(1024),
    /** The address the middleware checks. */
    url: v.string(),
    /** The address the visitor requested, if the project normalizes addresses. */
    originalUrl: v.string().optional(),
    method: v.string(),
    headers: getHeadersSchema(),
    hasBody: v.boolean(),
    identity: v.unknown(),
  }).strict()
);
export type WorkerMiddlewareInput = InferSchema<ReturnType<typeof getWorkerMiddlewareInputSchema>>;

export const getMiddlewareNextResultSchema = defineSchema((v) =>
  v.object({
    status: v.number().int().min(200).max(599),
    statusText: v.string(),
    headers: getHeadersSchema(),
    hasBody: v.boolean(),
  }).strict().nullable()
);
export type MiddlewareNextResult = InferSchema<ReturnType<typeof getMiddlewareNextResultSchema>>;

export const getMiddlewareReadSchema = defineSchema((v) => v.enum(["request", "response"]));
export type MiddlewareBodySource = InferSchema<ReturnType<typeof getMiddlewareReadSchema>>;

/** What the middleware answered. Null when it returned no response. */
export const getWorkerMiddlewareResultSchema = defineSchema((v) =>
  v.object({
    status: v.number().int().min(200).max(599),
    statusText: v.string(),
    headers: getHeadersSchema(),
    /**
     * `next`: the body of the response `next()` returned, which the middleware
     * did not read. `written`: the bytes it sent through the write service.
     */
    body: v.enum(["none", "next", "written"]),
  }).strict().nullable()
);
export type WorkerMiddlewareResult = InferSchema<
  ReturnType<typeof getWorkerMiddlewareResultSchema>
>;
