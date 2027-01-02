/**
 * JSON calls from project code in a project worker to the server that runs its
 * agent.
 *
 * The server answers each call in the async context of the tool call that made
 * it, so the call acts with the authority of that tool call and ends with it.
 * A failure comes back with its public details, as an in-process call would
 * throw it.
 *
 * @module agent/hosted/worker-agent-host-service
 */

import { INVALID_ARGUMENT, isVeryfrontError } from "#veryfront/errors";
import { sanitizeDiagnosticText } from "#veryfront/errors/safe-diagnostics.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { deserializeWorkerError } from "#veryfront/security/sandbox/worker-error-boundary.ts";
import { callWorkerHost } from "#veryfront/security/sandbox/worker-host-call.ts";
import {
  MAX_PROJECT_WORK_JSON_BYTES,
  MAX_WORKER_HOST_CALLS_PER_REQUEST,
  type WorkerHostServices,
} from "#veryfront/security/sandbox/worker-types.ts";

/** Calls in flight that leave a place free for one that cancels another. */
export const MAX_ORDINARY_HOST_CALLS = MAX_WORKER_HOST_CALLS_PER_REQUEST - 1;
const encoder = new TextEncoder();

type HostService = WorkerHostServices[string];

/** The public details of a failure, which `deserializeWorkerError` reads. */
export function describeError(error: unknown): Record<string, unknown> {
  if (!isVeryfrontError(error)) {
    const message = error instanceof Error ? error.message : "The call failed";
    return { name: "Error", message: sanitizeDiagnosticText(message) };
  }
  const { slug, category, status, title, suggestion, detail, instance } = error;
  return {
    name: error.name,
    message: sanitizeDiagnosticText(error.message),
    problem: {
      slug,
      category,
      status,
      title,
      suggestion,
      ...(detail === undefined ? {} : { detail: sanitizeDiagnosticText(detail) }),
      ...(instance === undefined ? {} : { instance }),
    },
  };
}

/** `text`, unless it is too large to cross between the server and a worker. */
function assertJsonSize(text: unknown, what: string): string {
  if (
    typeof text !== "string" || text.length > MAX_PROJECT_WORK_JSON_BYTES ||
    encoder.encode(text).byteLength > MAX_PROJECT_WORK_JSON_BYTES
  ) {
    throw INVALID_ARGUMENT.create({ detail: `The call's ${what} is not JSON of a valid size` });
  }
  return text;
}

/** Server side of one service. Create it inside the tool call it belongs to. */
export function createAgentHostService(
  run: (input: unknown, signal: AbortSignal) => Promise<unknown>,
): HostService {
  const runInToolCall = AsyncLocalStorage.snapshot();
  return async (payload, { signal }) => {
    try {
      const input: unknown = JSON.parse(assertJsonSize(payload, "input"));
      const result = await runInToolCall(() => run(input, signal));
      return assertJsonSize(JSON.stringify({ result }), "result");
    } catch (error) {
      return JSON.stringify({ error: describeError(error) });
    }
  };
}

/**
 * Worker side: call a service of the running request and wait for its JSON
 * result. One place is kept free for `urgent` calls, which end other calls. A
 * call that still waits for a place when `signal` aborts is never sent.
 */
export async function callAgentHostService(
  service: string,
  input: unknown,
  { urgent = false, signal }: { urgent?: boolean; signal?: AbortSignal } = {},
): Promise<unknown> {
  const maxActive = urgent ? MAX_WORKER_HOST_CALLS_PER_REQUEST : MAX_ORDINARY_HOST_CALLS;
  const text = await callWorkerHost(service, JSON.stringify(input), maxActive, signal) as string;
  const answer = JSON.parse(text) as {
    result?: unknown;
    error?: unknown;
  };
  if (answer.error !== undefined) throw deserializeWorkerError(answer.error);
  return answer.result;
}
