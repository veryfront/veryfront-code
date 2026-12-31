import { assertEquals, assertExists } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { recordRequestPeerFromTransport } from "#veryfront/platform/adapters/runtime/shared/request-peer.ts";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import { createCtx } from "../request/internal-agent-run.test-helpers.ts";
import { DebugContextHandler } from "./debug-context.handler.ts";

describe("local debug context", () => {
  it("shows only credential lengths even to a trusted caller", async () => {
    const req = sealIngressCredentials(
      new Request("http://localhost/_vf_debug/context", {
        headers: { host: "localhost", "x-token": "sample-value" },
      }),
    );
    recordRequestPeerFromTransport(req, {
      runtime: "deno",
      transport: "tcp",
      hostname: "127.0.0.1",
    });
    const { response } = await new DebugContextHandler().handle(req, {
      ...createCtx(),
      isLocalProject: true,
      proxyToken: "proxy-value",
    });
    assertExists(response);
    assertEquals(response.status, 200);
    const text = await response.text();
    assertEquals(text.includes("sample-value"), false);
    assertEquals(text.includes("proxy-value"), false);
    const info = JSON.parse(text);
    assertEquals(info.request.headers["x-token"], "[12 chars]");
    assertEquals(info.context.proxyToken, "[11 chars]");
  });
});
