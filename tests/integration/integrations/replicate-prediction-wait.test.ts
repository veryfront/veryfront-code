import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";
import { INTEGRATION_REQUEST_TIMEOUT_MS } from "../../../src/integrations/limits.ts";

const TOOL_ID = "replicate__create_prediction";

// Replicate is experimental, so the visible catalog hides it; read the generated one.
function createPrediction() {
  const replicate = connectors.find((connector) => connector.name === "replicate");
  const endpoint = replicate?.tools.find((tool) => tool.id === TOOL_ID)?.endpoint;
  assert(endpoint, `${TOOL_ID} is missing from the generated Replicate catalog`);
  return endpoint;
}

async function preferHeaderSent(args: Record<string, unknown>) {
  const sent: Array<string | null> = [];
  await executeLocalIntegrationEndpoint({
    connectorName: "replicate",
    toolId: TOOL_ID,
    endpoint: createPrediction(),
    args: { version: "a".repeat(64), input: { prompt: "an astronaut" }, ...args },
    authHeaders: {},
    allowedOrigin: "https://api.replicate.com",
    transport: ({ init }) => {
      sent.push(new Headers(init.headers).get("Prefer"));
      return Promise.resolve(Response.json({ id: "p1", status: "starting" }, { status: 201 }));
    },
  });
  return sent;
}

// Replicate holds the request open for the Prefer wait while it bills the
// prediction. A wait past the tool's own timeout aborts the call before the
// prediction ID comes back, so a retry starts a second billed prediction.
describe("Replicate Create Prediction wait", () => {
  it("asks Replicate to wait less than the tool timeout by default", async () => {
    const sent = await preferHeaderSent({});
    assertEquals(sent.length, 1);
    const seconds = Number(/^wait=(\d+)$/.exec(sent[0] ?? "")?.[1]);
    assert(seconds > 0 && seconds * 1000 < INTEGRATION_REQUEST_TIMEOUT_MS, `sent ${sent[0]}`);
  });

  it("refuses a wait the tool timeout would cut off, before anything is billed", async () => {
    let refused = false;
    await preferHeaderSent({ wait: "wait=60" }).then(
      (sent) => assertEquals(sent, [], "wait=60 should not reach Replicate"),
      () => {
        refused = true;
      },
    );
    assertEquals(refused, true);
  });
});
