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
  type WorkerHostServices,
} from "#veryfront/security/sandbox/worker-types.ts";

type HostService = WorkerHostServices[string];

function describeError(error: unknown): Record<string, unknown> {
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

/** Server side of one service. Create it inside the tool call it belongs to. */
export function createAgentHostService(
  run: (input: unknown, signal: AbortSignal) => Promise<unknown>,
): HostService {
  const runInToolCall = AsyncLocalStorage.snapshot();
  return async (payload, { signal }) => {
    try {
      if (typeof payload !== "string" || payload.length > MAX_PROJECT_WORK_JSON_BYTES) {
        throw INVALID_ARGUMENT.create({ detail: "The call's input is not JSON of a valid size" });
      }
      const input: unknown = JSON.parse(payload);
      const result = await runInToolCall(() => run(input, signal));
      return JSON.stringify({ result });
    } catch (error) {
      return JSON.stringify({ error: describeError(error) });
    }
  };
}

/** Worker side: call a service of the running request and wait for its JSON result. */
export async function callAgentHostService(service: string, input: unknown): Promise<unknown> {
  const answer = JSON.parse(await callWorkerHost(service, JSON.stringify(input)) as string) as {
    result?: unknown;
    error?: unknown;
  };
  if (answer.error !== undefined) throw deserializeWorkerError(answer.error);
  return answer.result;
}
