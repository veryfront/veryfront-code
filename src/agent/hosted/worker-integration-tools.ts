/**
 * Integration calls and listings for project code in a project worker.
 *
 * @module agent/hosted/worker-integration-tools
 */

import { isVeryfrontError, NOT_SUPPORTED } from "#veryfront/errors";
import {
  enableHostIntegrationTools,
  type HostIntegrationTools,
} from "#veryfront/integrations/host-integration-tools.ts";
import type { RemoteIntegrationToolDiscoveryResult } from "#veryfront/integrations/remote-tools.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { holdWorkerRequest } from "#veryfront/security/sandbox/worker-host-call.ts";
import { logger } from "#veryfront/utils";
import { callAgentHostService } from "./worker-agent-host-service.ts";
import {
  AGENT_INTEGRATION_CALL_SERVICE,
  AGENT_INTEGRATION_CANCEL_SERVICE,
  AGENT_INTEGRATION_LIST_SERVICE,
} from "./worker-agent-work-protocol.ts";

async function callServer(
  service: string,
  input: unknown,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  try {
    return await callAgentHostService(service, input, { signal });
  } catch (error) {
    if (isVeryfrontError(error) || !(error instanceof Error)) throw error;
    if (error.message !== "Host service call failed") throw error;
    // The server offers no integrations to this kind of project code.
    throw NOT_SUPPORTED.create({
      detail: "Integration tools are only available to the code of a tool that an agent " +
        "calls, or that a workflow step names by its id",
    });
  }
}

/** Send one request. The server ends it when `signal` aborts, and the caller stops waiting. */
async function request(
  service: string,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const id = crypto.randomUUID();
  const inToolCall = AsyncLocalStorage.snapshot();
  const stopped = Promise.withResolvers<never>();
  const cancel = () => {
    stopped.reject(signal?.reason);
    inToolCall(() =>
      callAgentHostService(AGENT_INTEGRATION_CANCEL_SERVICE, { id }, { urgent: true })
    )
      // A tool call that has ended already cancelled its requests.
      .catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([callServer(service, { id, ...input }, signal), stopped.promise]);
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

/**
 * A listing that cannot be read is unavailable, as it is without a project worker.
 * Only a cancelled one fails.
 */
async function list(
  signal: AbortSignal | undefined,
): Promise<RemoteIntegrationToolDiscoveryResult> {
  try {
    return await send(
      AGENT_INTEGRATION_LIST_SERVICE,
      {},
      signal,
    ) as RemoteIntegrationToolDiscoveryResult;
  } catch (error) {
    signal?.throwIfAborted();
    logger.warn("Integration tools could not be listed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: "unavailable", reason: "request_failed" };
  }
}

/** A tool may leave a call unawaited. Its request stays open until the call settles. */
function send(
  service: string,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const work = request(service, input, signal);
  holdWorkerRequest(work);
  return work;
}

const serverIntegrationTools: HostIntegrationTools = {
  run: (name, input, signal) => send(AGENT_INTEGRATION_CALL_SERVICE, { name, input }, signal),
  list,
};

/** Send integration calls through the server from now on. A work handler calls this as it loads. */
export function enableWorkerIntegrationTools(): void {
  enableHostIntegrationTools(serverIntegrationTools);
}
