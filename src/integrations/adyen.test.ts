import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "./_data.ts";
import { executeLocalIntegrationEndpoint } from "./local-endpoint-executor.ts";
import { toolDefinition } from "./local-tool-source.ts";

const adyen = connectors.find((connector) => connector.name === "adyen");
const origin = "https://checkout-test.adyen.com";

const reads: {
  name: string;
  args: Record<string, unknown>;
  path: string;
  query: [string, string][];
  required: string;
}[] = [
  {
    name: "get_payment_link",
    args: { linkId: "PL/1?x" },
    path: `/v71/paymentLinks/${encodeURIComponent("PL/1?x")}`,
    query: [],
    required: "linkId",
  },
];

function readTool(name: string) {
  const toolId = `adyen__${name}`;
  const tool = adyen?.tools.find((candidate) => candidate.id === toolId);
  assert(tool?.endpoint, `Missing ${toolId}`);
  assertEquals(tool.kind, "read", toolId);
  assertEquals(tool.requiresWrite, false, toolId);
  assertEquals(tool.endpoint.method, "GET", toolId);
  assertEquals(toolDefinition({ ...tool, id: toolId }, tool.endpoint, []).annotations, {
    readOnlyHint: true,
    destructiveHint: false,
  });
  // The tool source resolves the Checkout host from the connection; the test host stands in for it.
  const endpoint = {
    ...tool.endpoint,
    url: tool.endpoint.url.replace("{{env.ADYEN_CHECKOUT_HOST}}", "checkout-test.adyen.com"),
  };
  return { toolId, endpoint };
}

describe("Adyen Checkout reads", () => {
  for (const { name, args, path, query, required } of reads) {
    it(`reads ${name} from ${path}`, async () => {
      const { toolId, endpoint } = readTool(name);
      let calls = 0;
      const invoke = (input: Record<string, unknown>) =>
        executeLocalIntegrationEndpoint({
          connectorName: "adyen",
          toolId,
          endpoint,
          args: input,
          requiresWrite: false,
          authHeaders: { "X-API-Key": "adyen-key" },
          allowedOrigin: origin,
          transport: ({ url, init }) => {
            calls++;
            assertEquals(init.method, "GET");
            assertEquals(init.body, undefined);
            assertEquals(url.origin, origin);
            assertEquals(url.pathname, path);
            assertEquals([...url.searchParams].sort(), [...query].sort());
            assertEquals(new Headers(init.headers).get("X-API-Key"), "adyen-key");
            return Promise.resolve(Response.json({ id: "record" }));
          },
        });
      assertEquals(await invoke(args), { id: "record" });
      assertEquals(calls, 1);
      const { [required]: _omitted, ...rest } = args;
      await assertRejects(() => invoke(rest), Error, `"${required}" is required`);
      assertEquals(calls, 1);
    });
  }
});
