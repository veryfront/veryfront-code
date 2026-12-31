import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { sealIngressCredentials } from "#veryfront/security/http/ingress-credentials.ts";
import { createCtx } from "../internal-agent-run.test-helpers.ts";
import { getRuntimeApiToken } from "./run-credentials.ts";

function request(headers: Record<string, string>) {
  return sealIngressCredentials(
    new Request("https://example.com/api/control-plane/runs/run/execute", {
      method: "POST",
      headers,
    }),
  );
}

describe("getRuntimeApiToken", () => {
  it("takes the sealed API credential before a bearer credential or proxy fallback", () => {
    const ctx = { ...createCtx(), proxyToken: "proxy" };
    const req = request({ "x-token": "api", authorization: "Bearer user" });
    assertEquals(req.headers.has("x-token"), false);
    assertEquals(getRuntimeApiToken(req, ctx), "api");
    assertEquals(getRuntimeApiToken(request({ authorization: "bEaReR user" }), ctx), "user");
  });

  it("falls back on non-bearer credentials and returns an empty value without authority", () => {
    assertEquals(
      getRuntimeApiToken(request({ authorization: "Basic other" }), {
        ...createCtx(),
        proxyToken: "proxy",
      }),
      "proxy",
    );
    assertEquals(getRuntimeApiToken(request({}), createCtx()), "");
  });
});
