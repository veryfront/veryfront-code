import { requireHostPrivateApiHttps } from "#veryfront/config/host-api-base.ts";
import { PERMISSION_DENIED } from "#veryfront/errors";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import {
  createIntegrationRequestSignalScope,
  discardResponseBody,
  isValidIntegrationApiToken,
  readBoundedResponseJson,
} from "#veryfront/integrations/integration-transport.ts";
import { MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES } from "#veryfront/integrations/limits.ts";
import { snapshotBoundedJsonValue } from "#veryfront/schemas/json-value.ts";

const MAX_REQUEST_BYTES = 65536;
const encoder = new TextEncoder();
const operationPattern = /^[a-zA-Z0-9_-]+__[a-zA-Z0-9_-]+$/;
const refused = () => PERMISSION_DENIED.create({ detail: "Tool test integration call refused" });

/**
 * Host-only client for the dedicated tool-test broker. The grant remains in
 * this closure and is sent anew on every operation so the API rechecks authority.
 * Creating a client grants no worker access and does not enable integration execution.
 */
export function createToolTestIntegrationCaller(input: {
  apiBaseUrl: string;
  token: string;
  operations: readonly string[];
}): (
  operation: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown> {
  const { token } = input;
  const base = new URL(requireHostPrivateApiHttps(input.apiBaseUrl));
  if (
    base.username || base.password || base.search || base.hash ||
    !isValidIntegrationApiToken(token) ||
    !input.operations.length || input.operations.length > 1024 ||
    input.operations.some((name) => name.length > 128 || !operationPattern.test(name))
  ) throw refused();
  const operations = new Set(input.operations);
  const url = new URL("/internal/tool-test-integration-calls", base).href;

  return async (operation, args, signal) => {
    signal?.throwIfAborted();
    if (!operations.has(operation)) throw refused();
    const scope = createIntegrationRequestSignalScope(signal);
    try {
      const snapshot = snapshotBoundedJsonValue(args);
      if (
        !snapshot.success || snapshot.value === null || typeof snapshot.value !== "object" ||
        Array.isArray(snapshot.value)
      ) throw refused();
      const body = JSON.stringify({
        operation,
        arguments: snapshot.value,
      });
      if (encoder.encode(body).byteLength > MAX_REQUEST_BYTES) throw refused();
      const response = await createVeryfrontApiOriginBoundOutboundFetch(base.href)(url, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "x-veryfront-tool-test-token": token,
        },
        body,
        signal: scope.signal,
      });
      if (!response.ok) {
        discardResponseBody(response);
        throw refused();
      }
      const result = await readBoundedResponseJson(
        response,
        MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES,
        scope.signal,
        "Tool test result",
      );
      if (
        result === null || typeof result !== "object" ||
        !Array.isArray((result as { content?: unknown }).content)
      ) throw refused();
      return result;
    } catch {
      signal?.throwIfAborted();
      // Broker and transport failures may contain credentials or provider details.
      throw refused();
    } finally {
      scope.dispose();
    }
  };
}
