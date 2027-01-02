import { requireHostPrivateApiHttps } from "#veryfront/config/host-api-base.ts";
import { API_CLIENT_ERROR, PERMISSION_DENIED } from "#veryfront/errors";
import { createVeryfrontApiOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import {
  createIntegrationRequestSignalScope,
  discardResponseBody,
  isValidIntegrationApiToken,
  readBoundedResponseJson,
} from "#veryfront/integrations/integration-transport.ts";
import { MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES } from "#veryfront/integrations/limits.ts";
import {
  snapshotBoundedJsonValue,
  snapshotBoundedParsedJsonValue,
} from "#veryfront/schemas/json-value.ts";
import { logger } from "#veryfront/utils";
import {
  MAX_TOOL_TEST_OPERATIONS,
  toolTestOperationsSchema,
} from "./tool-test-operations-schema.ts";

const MAX_REQUEST_BYTES = 65536;
const encoder = new TextEncoder();
const refused = () => PERMISSION_DENIED.create({ detail: "Tool test integration call refused" });

function boundedToolResult(raw: unknown) {
  const parsed = snapshotBoundedParsedJsonValue(raw, MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES);
  if (!parsed.success) throw new TypeError("Invalid tool test result");
  const result = parsed.value;
  if (
    result === null || typeof result !== "object" || Array.isArray(result) ||
    !Array.isArray(result.content) ||
    (result.isError !== undefined && typeof result.isError !== "boolean")
  ) throw new TypeError("Invalid tool test result");
  return result;
}

/**
 * Host-only client for the dedicated tool-test broker. The grant remains in
 * this closure and is sent anew on every operation so the API rechecks authority.
 * A native result with isError set is a tool failure for the caller to handle.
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
    !input.operations.length || input.operations.length > MAX_TOOL_TEST_OPERATIONS
  ) throw refused();
  const admitted = toolTestOperationsSchema().safeParse(input.operations);
  if (!admitted.success) throw refused();
  const operations = new Set(admitted.data);
  const url = new URL("/internal/tool-test-integration-calls", base).href;

  return async (operation, args, signal) => {
    signal?.throwIfAborted();
    if (!operations.has(operation)) throw refused();
    const scope = createIntegrationRequestSignalScope(signal);
    let dispatched = false;
    let status: number | undefined;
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
      const send = createVeryfrontApiOriginBoundOutboundFetch(base.href, () => {
        dispatched = true;
      });
      const response = await send(url, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "x-veryfront-tool-test-token": token,
        },
        body,
        signal: scope.signal,
      });
      status = response.status;
      if (!response.ok) {
        discardResponseBody(response);
        throw new TypeError("Tool test broker request failed");
      }
      const raw = await readBoundedResponseJson(
        response,
        MAX_INTEGRATION_TOOL_CALL_RESPONSE_BYTES,
        scope.signal,
        "Tool test result",
      );
      return boundedToolResult(raw);
    } catch {
      signal?.throwIfAborted();
      if (status === 403 || (!dispatched && status === undefined)) throw refused();
      // The operation may have run. Discard diagnostics that could contain credentials.
      logger.warn("Tool test integration outcome is unknown", { status });
      throw API_CLIENT_ERROR.create({
        status: 502,
        detail: "Tool test integration outcome is unknown. Check the provider before retrying.",
      });
    } finally {
      scope.dispose();
    }
  };
}
