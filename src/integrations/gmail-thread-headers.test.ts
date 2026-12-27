import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getConnector } from "./index.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";

const threadUrl = "https://gmail.googleapis.com/gmail/v1/users/me/threads/thread_1?format=metadata";

async function getThreadRequests(args: Record<string, unknown>) {
  const toolId = "gmail__get_thread";
  const endpoint = getConnector("gmail")?.tools.find((tool) => tool.id === toolId)?.endpoint;
  assertExists(endpoint);
  const requests: string[] = [];
  await executeLocalIntegrationEndpoint({
    connectorName: "gmail",
    toolId,
    endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://gmail.googleapis.com",
    transport: ({ url, init }) => {
      requests.push(`${init.method} ${url.href}`);
      return Promise.resolve(Response.json({ id: "thread_1", messages: [] }));
    },
  });
  return requests;
}

describe("Gmail thread metadata", () => {
  it("sends a separate metadataHeaders parameter for each requested header", async () => {
    const requests = await getThreadRequests({
      threadId: "thread_1",
      format: "metadata",
      metadataHeaders: ["From", "Subject"],
    });
    assertEquals(requests, [`GET ${threadUrl}&metadataHeaders=From&metadataHeaders=Subject`]);
  });

  it("keeps the original request when metadataHeaders is omitted", async () => {
    const requests = await getThreadRequests({ threadId: "thread_1", format: "metadata" });
    assertEquals(requests, [`GET ${threadUrl}`]);
  });
});
