/**
 * Describes the MCP servers of an agent and calls their functions, in the project worker.
 *
 * @module agent/hosted/worker-agent-mcp-work
 */

import type { ToolExecutionContext } from "#veryfront/tool/types.ts";
import { runOutsideRequests } from "#veryfront/utils/logger/request-context.ts";
import { toJson } from "./worker-agent-json.ts";
import {
  MCP_FUNCTION_TIMEOUT_MS,
  type WorkerMcpAnswer,
  type WorkerMcpCall,
  type WorkerMcpField,
} from "./worker-agent-work-protocol.ts";

type Failure = Extract<WorkerMcpAnswer, { failure: unknown }>["failure"];

/** No server takes headers of this size. The limit leaves room for the answers of all others. */
const MAX_ANSWER_LENGTH = 128 * 1024;

// Captured before project code runs, which shares these globals.
const { entries: objectEntries, hasOwn } = Object;
const { isArray } = Array;
const { stringify } = JSON;
const NativeHeaders = Headers;
const NativePromise = Promise;
const startTimer = setTimeout;
const stopTimer = clearTimeout;

/** What the server reads in place of a function. */
const FUNCTION = { function: true };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/**
 * Any `Headers` object as plain pairs, so that it has a JSON form. Null, which the
 * server refuses, when a value is not set: JSON would leave it out.
 */
function toPlainHeaders(headers: unknown): unknown {
  if (headers instanceof NativeHeaders) {
    const pairs = [...headers];
    // A `Headers` object keeps a value that is not set as this text.
    return pairs.some(([, value]) => value === "undefined") ? null : pairs;
  }
  const isSet = !isRecord(headers) ||
    objectEntries(headers).every(([, value]) => value !== undefined);
  return isSet ? headers : null;
}

function describeAuth(auth: unknown): unknown {
  if (!isRecord(auth)) return auth ?? null;
  if (typeof auth.token === "function") return { ...auth, token: FUNCTION };
  if (typeof auth.headers === "function") return { ...auth, headers: FUNCTION };
  const headers = toPlainHeaders(auth.headers);
  return headers === null ? null : { ...auth, headers };
}

/** The servers with their functions marked and their headers as plain data. */
export function describeMcpServers(servers: unknown): unknown {
  if (!isArray(servers)) return servers;
  return servers.map((server) => {
    if (!isRecord(server)) return server;
    const { transport } = server;
    return {
      ...server,
      ...(isRecord(transport) && typeof transport.url === "function"
        ? { transport: { ...transport, url: FUNCTION } }
        : {}),
      ...(hasOwn(server, "auth") ? { auth: describeAuth(server.auth) } : {}),
    };
  });
}

function readField(server: Record<string, unknown>, field: WorkerMcpField): unknown {
  const { transport, auth } = server;
  if (field === "transport.url") return isRecord(transport) ? transport.url : undefined;
  if (!isRecord(auth)) return undefined;
  return field === "auth.token" ? auth.token : auth.headers;
}

/** A function that gives no value in time counts as failed. The others still answer. */
async function callInTime(call: () => unknown): Promise<{ value: unknown } | { failure: Failure }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new NativePromise((resolve, reject) => {
      timer = runOutsideRequests(() =>
        startTimer(() => resolve({ failure: "timeout" }), MCP_FUNCTION_TIMEOUT_MS)
      );
      (async () => ({ value: await call() }))().then(resolve, reject);
    });
  } catch {
    // The error can contain a credential, so it stays here.
    return { failure: "failed" };
  } finally {
    stopTimer(timer);
  }
}

async function answerCall(
  servers: unknown,
  { server: index, serverId, field }: WorkerMcpCall,
  context: ToolExecutionContext | undefined,
): Promise<WorkerMcpAnswer> {
  const server: unknown = isArray(servers) ? servers[index] : undefined;
  const resolve = isRecord(server) && server.id === serverId ? readField(server, field) : undefined;
  if (typeof resolve !== "function") return { failure: "missing" };
  const result = await callInTime(() => resolve(context));
  if ("failure" in result) return result;
  if (result.value === undefined) return {};
  try {
    const value = toJson(field === "auth.headers" ? toPlainHeaders(result.value) : result.value);
    return { value: stringify(value).length > MAX_ANSWER_LENGTH ? null : value };
  } catch {
    return { value: null };
  }
}

/**
 * Call the functions that `calls` names at the same time. A value is absent or null when it cannot
 * be used, and no answer changes another.
 */
export async function resolveWorkerMcpValues(
  servers: unknown,
  calls: readonly WorkerMcpCall[],
  createContext: () => ToolExecutionContext | undefined,
): Promise<{ answers: WorkerMcpAnswer[] }> {
  return {
    answers: await NativePromise.all(
      calls.map((call) => answerCall(servers, call, createContext())),
    ),
  };
}
