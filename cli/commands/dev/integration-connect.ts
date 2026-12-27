import { createIntegrationClient } from "veryfront/integrations";
import { connectIntegration } from "../integration/connect.ts";
import { connectedDevApiBaseUrl } from "./connected-dev.ts";

interface LocalConnectAuth {
  apiToken?: string;
  apiBaseUrl?: string;
  projectSlug?: string;
}

/** Bind consent to the current linked project and require an observed connection. */
export function createLocalIntegrationConnect(
  options: { isProxyMode: boolean },
  getAuth: () => LocalConnectAuth,
  dependencies = { createIntegrationClient, connectIntegration },
) {
  const { createIntegrationClient, connectIntegration } = dependencies;
  return async (target: string, scope: "user" | "project", signal: AbortSignal) => {
    const { apiToken, apiBaseUrl, projectSlug } = getAuth();
    if (options.isProxyMode || !apiToken || !projectSlug) return false;
    const client = await createIntegrationClient({
      apiBaseUrl: connectedDevApiBaseUrl(apiBaseUrl),
      authToken: apiToken,
      projectReference: projectSlug,
      abortSignal: signal,
    });
    const result = await connectIntegration(
      client,
      {
        subcommand: "connect",
        target,
        scope,
        noBrowser: false,
        timeout: 300,
      },
      {},
      signal,
    );
    return typeof result === "object" && result !== null && "status" in result &&
      result.status === "connection_observed";
  };
}
