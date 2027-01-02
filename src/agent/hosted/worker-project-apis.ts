/**
 * Knowledge search, the sandbox API and integration tools for project code in a project worker.
 * The server sends their requests with the credential of the running request.
 *
 * @module agent/hosted/worker-project-apis
 */

import {
  enableHostKnowledgeSearch,
  type KnowledgeLookupOutput,
} from "#veryfront/knowledge/knowledge.ts";
import { AsyncLocalStorage } from "#veryfront/platform/compat/async-context.ts";
import { enableHostSandboxApi, type HostSandboxResponse } from "#veryfront/sandbox/config.ts";
import { callAgentHostService } from "./worker-agent-host-service.ts";
import {
  AGENT_KNOWLEDGE_SEARCH_SERVICE,
  AGENT_SANDBOX_CANCEL_SERVICE,
  AGENT_SANDBOX_REQUEST_SERVICE,
} from "./worker-agent-work-protocol.ts";
import { enableWorkerIntegrationTools } from "./worker-integration-tools.ts";

/** Send these requests through the server from now on. A work handler calls this as it loads. */
export function enableWorkerProjectApis(): void {
  enableWorkerIntegrationTools();
  enableHostKnowledgeSearch((search) =>
    callAgentHostService(AGENT_KNOWLEDGE_SEARCH_SERVICE, search) as Promise<
      KnowledgeLookupOutput
    >
  );
  enableHostSandboxApi(async (request, signal) => {
    const id = crypto.randomUUID();
    const inToolCall = AsyncLocalStorage.snapshot();
    const cancel = () => {
      inToolCall(() => callAgentHostService(AGENT_SANDBOX_CANCEL_SERVICE, { id }, { urgent: true }))
        // A tool call that has ended already cancelled its requests.
        .catch(() => {});
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await callAgentHostService(AGENT_SANDBOX_REQUEST_SERVICE, {
        id,
        request,
      }) as HostSandboxResponse;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  });
}
