import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const unzer = connectors.find((connector) => connector.name === "unzer");
const origin = "https://api.unzer.com";
const odd = "a/b?c";
const encoded = encodeURIComponent(odd);

const reads: { name: string; args: Record<string, unknown>; path: string; required?: string }[] = [
  { name: "list_webhooks", args: {}, path: "/v1/webhooks" },
  {
    name: "get_webhook",
    args: { webhookId: odd },
    path: `/v1/webhooks/${encoded}`,
    required: "webhookId",
  },
  {
    name: "get_metadata",
    args: { metadataId: odd },
    path: `/v1/metadata/${encoded}`,
    required: "metadataId",
  },
  { name: "get_keypair_types", args: {}, path: "/v1/keypair/types" },
];

function readTool(name: string) {
  const toolId = `unzer__${name}`;
  const tool = unzer?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing ${toolId}`);
  assertEquals(tool.kind, "read", toolId);
  assertEquals(tool.requiresWrite, false, toolId);
  assertEquals(tool.endpoint.method, "GET", toolId);
  assertEquals(toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  return { toolId, endpoint: tool.endpoint };
}

const paymentTypes = [{ type: "card", allowCustomerTypes: "B2C,B2B" }];
const keyPair = { publicKey: "s-pub-1", privateKey: "s-priv-secret", paymentTypes };

describe("Unzer reads", () => {
  for (const { name, args, path, required } of reads) {
    it(`reads ${name} from ${path}`, async () => {
      const { toolId, endpoint } = readTool(name);
      let calls = 0;
      const invoke = (input: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "unzer",
          toolId,
          endpoint,
          args: input,
          requiresWrite: false,
          authHeaders: { Authorization: "Basic cy1wcml2LTE6" },
          allowedOrigin: origin,
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.origin, origin);
            assertEquals(url.pathname, path);
            assertEquals(url.search, "");
            assertEquals(new Headers(init.headers).get("Authorization"), "Basic cy1wcml2LTE6");
            return Promise.resolve(
              Response.json(name === "get_keypair_types" ? keyPair : { id: "record" }),
            );
          },
        });
      const result = await invoke(args);
      if (name === "get_keypair_types") {
        assertEquals(result, paymentTypes);
        assertEquals(JSON.stringify(result).includes("s-priv-secret"), false);
      } else {
        assertEquals(result, { id: "record" });
      }
      assertEquals(calls, 1);
      if (required) {
        await assertRejects(() => invoke({}), Error, `"${required}" is required`);
        assertEquals(calls, 1);
      }
    });
  }
});
