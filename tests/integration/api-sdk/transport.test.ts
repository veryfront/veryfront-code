import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createApiConfig } from "../../../src/api/client.ts";

describe("canonical SDK configuration", () => {
  it("supplies JSON and raw transports with host credentials and no retry", async () => {
    const { withMockFetch } = await import("#veryfront/testing/mock-fetch.ts");
    let calls = 0;
    await withMockFetch((input, init) => {
      calls++;
      assertEquals(new Request(input, init).headers.get("Authorization"), "Bearer example");
      return Promise.resolve(
        new Response('{"id":"example"}', { headers: { "content-type": "application/json" } }),
      );
    }, async () => {
      const config = createApiConfig({
        baseUrl: "https://api.veryfront.org",
        getToken: () => "example",
      });
      assertEquals(await config.transport.request("/projects/example"), { id: "example" });
      const response = await config.responseTransport!.request("/projects/example");
      assertEquals(response.bodyUsed, false);
      await response.body?.cancel();
      assertEquals(calls, 2);
    });
    calls = 0;
    await withMockFetch(() => {
      calls++;
      return Promise.reject(new Error("network refusal"));
    }, async () => {
      const config = createApiConfig({
        baseUrl: "https://api.veryfront.org",
        getToken: () => "example",
      });
      await assertRejects(() =>
        config.transport.request("/projects", { method: "POST", body: "{}" })
      );
      assertEquals(calls, 1);
    });
  });
});
