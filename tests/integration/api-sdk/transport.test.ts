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

it("selects upload metadata or bytes without permitting redirects", async () => {
  const { withMockFetch } = await import("#veryfront/testing/mock-fetch.ts");
  const { createProjectsApi } = await import("../../../src/api/projects.generated.ts");
  const accepts: (string | null)[] = [];
  await withMockFetch((input, init) => {
    const request = new Request(input, init);
    accepts.push(request.headers.get("accept"));
    assertEquals(request.redirect, "error");
    const binary = request.headers.get("accept") !== "application/json";
    return Promise.resolve(
      new Response(binary ? "bytes" : '{"id":"example"}', {
        headers: { "content-type": binary ? "application/octet-stream" : "application/json" },
      }),
    );
  }, async () => {
    const api = createProjectsApi(
      createApiConfig({ baseUrl: "https://api.veryfront.org", getToken: () => "example" }),
    );
    const input = { path: { project_reference: "example", upload_reference: "upload" } };
    assertEquals(await (await api.getUpload(input)).json(), { id: "example" });
    assertEquals(
      await (await api.getUpload(input, { accept: "application/octet-stream" })).text(),
      "bytes",
    );
    await assertRejects(
      () => api.getUpload(input, { accept: "text/plain" }),
      TypeError,
      "response content type",
    );
    assertEquals(
      await (await api.getFile({ path: { project_reference: "example", file_path: "file.txt" } }))
        .json(),
      { id: "example" },
    );
    assertEquals(
      await (await api.getFile({ path: { project_reference: "example", file_path: "file.txt" } }, {
        accept: "text/plain",
      })).text(),
      "bytes",
    );
    assertEquals(accepts, [
      "application/json",
      "application/octet-stream",
      "application/json",
      "text/plain",
    ]);
  });
});
