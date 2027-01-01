import "#veryfront/schemas/_test-setup.ts";
import { assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { HandlerContext } from "../../types.ts";
import { createRuntimeApiClient } from "./runtime-api-client.ts";

const req = new Request("https://example.test/execute");

describe("runtime API client", () => {
  it("requires a runtime API token", () => {
    assertThrows(
      () => createRuntimeApiClient(req, { projectId: "project-1" } as HandlerContext),
      Error,
      "Missing project runtime API token",
    );
  });

  it("refuses a binary write outside a knowledge asset endpoint", () => {
    const client = createRuntimeApiClient(req, { proxyToken: "test-token" } as HandlerContext);
    assertThrows(
      () => client.putBytes("/projects/project-1/files/a.txt", new Uint8Array([1]), {}),
      Error,
      "Binary writes require a scoped knowledge asset endpoint",
    );
  });
});
