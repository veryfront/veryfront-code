import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { getConnector } from "./index.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";

const settingsUrl = "https://gmail.googleapis.com/gmail/v1/users/me/settings";
const address = { forwardingEmail: "alerts+archive@example.com", verificationStatus: "accepted" };

async function callRead(
  operation: string,
  args: Record<string, unknown>,
  path: string,
  result: unknown,
) {
  const toolId = "gmail__" + operation;
  const tool = getConnector("gmail")?.tools.find((item) => item.id === toolId);
  assertExists(tool?.endpoint, toolId);
  assertEquals(tool.kind, "read");
  assertEquals(tool.requiresWrite, false);
  const requests: unknown[] = [];
  const response = await executeLocalIntegrationEndpoint({
    connectorName: "gmail",
    toolId,
    endpoint: tool.endpoint,
    args,
    authHeaders: {},
    allowedOrigin: "https://gmail.googleapis.com",
    transport: ({ url, init }) => {
      requests.push([init.method, url.href, init.body]);
      return Promise.resolve(Response.json(result));
    },
  });
  assertEquals(requests, [["GET", settingsUrl + path, undefined]]);
  assertEquals(response, result);
}

describe("Gmail forwarding reads", () => {
  it("returns disabled auto-forwarding without inventing a destination", async () => {
    await callRead("get_auto_forwarding", {}, "/autoForwarding", { enabled: false });
  });

  it("returns the destination and disposition for enabled auto-forwarding", async () => {
    await callRead("get_auto_forwarding", {}, "/autoForwarding", {
      enabled: true,
      emailAddress: address.forwardingEmail,
      disposition: "leaveInInbox",
    });
  });

  it("lists forwarding addresses", async () => {
    await callRead("list_forwarding_addresses", {}, "/forwardingAddresses", {
      forwardingAddresses: [address],
    });
  });

  it("preserves an empty forwarding address list", async () => {
    await callRead("list_forwarding_addresses", {}, "/forwardingAddresses", {});
  });

  it("encodes a forwarding email as one path segment", async () => {
    await callRead(
      "get_forwarding_address",
      { forwardingEmail: address.forwardingEmail },
      "/forwardingAddresses/alerts%2Barchive%40example.com",
      address,
    );
  });
});
