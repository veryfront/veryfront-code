import "#veryfront/schemas/_test-setup.ts";
import { CONTROL_PLANE_RUNTIME_CAPABILITIES_PATH } from "#veryfront/channels/control-plane.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { options } from "./broker-ingress.test-helpers.ts";
import { createCanonicalCapabilitiesHandler } from "./canonical-capabilities.ts";

const url = "https://broker.example.test" + CONTROL_PLANE_RUNTIME_CAPABILITIES_PATH;
const config = { ...options("unused"), signal: new AbortController().signal };

describe("canonical capabilities admission", () => {
  it("requires a configuration confirmer to advertise configuration support", () => {
    assertThrows(
      () =>
        createCanonicalCapabilitiesHandler({ ...config, projectExecutionConfigurationVersion: 1 }),
      TypeError,
      "Invalid agent execution configuration capability",
    );
  });
  it("rejects ambiguous targets and shutdown requests before reading the body", async () => {
    const owner = new AbortController();
    const handler = createCanonicalCapabilitiesHandler({ ...config, signal: owner.signal });
    const post = (path: string) => new Request(path, { method: "POST", body: "{}" });
    const query = post(url + "?extra");
    assertEquals((await handler.handle(query)).status, 400);
    assertEquals(query.bodyUsed, false);
    owner.abort();
    const request = post(url);
    assertEquals((await handler.handle(request)).status, 503);
    assertEquals(request.bodyUsed, false);
  });
  it("distinguishes malformed from oversized bodies at the byte limit", async () => {
    const handler = createCanonicalCapabilitiesHandler(config);
    for (const [bytes, status] of [[4096, 400], [4097, 413]] as const) {
      const response = await handler.handle(
        new Request(url, { method: "POST", body: " ".repeat(bytes) }),
      );
      assertEquals(response.status, status);
      assertEquals(await response.json(), { errorCode: "BROKER_INGRESS_INVALID_BODY" });
    }
  });
});
