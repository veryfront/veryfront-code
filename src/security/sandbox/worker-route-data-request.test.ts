import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { snapshotWorkerRequest } from "./worker-script.ts";

const TEST_SOURCE_INTEGRATION_POLICY = {
  schemaVersion: 1,
  mode: "unrestricted",
} as const;

describe("worker route and data request snapshots", () => {
  it("snapshots the framework OPTIONS inspection flag as a boolean", () => {
    const request = {
      type: "inspect-api-route-methods",
      id: "authored-options-only",
      module: {
        source: "export function GET() {}",
        sha256: "a".repeat(64),
      },
      modulePath: "/project/app/api/route.ts",
      projectDir: "/project",
      sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
      includeFrameworkOptions: false,
    };

    const snapshot = snapshotWorkerRequest(request);
    assertEquals(snapshot.type, "inspect-api-route-methods");
    if (snapshot.type !== "inspect-api-route-methods") {
      throw new Error("Expected an API route inspection request");
    }
    assertEquals(snapshot.includeFrameworkOptions, false);
    assertThrows(
      () => snapshotWorkerRequest({ ...request, includeFrameworkOptions: "false" }),
      TypeError,
      "Invalid worker request includeFrameworkOptions",
    );
  });

  it("preserves the legacy fetch-data protocol through strict snapshotting", () => {
    const snapshot = snapshotWorkerRequest({
      type: "fetch-data",
      id: "fetch-data",
      modulePath: "/project/page.ts",
      context: {
        params: { slug: "one" },
        query: "page=2",
        request: {
          url: "http://localhost/page?page=2",
          method: "GET",
          headers: [],
          body: null,
        },
        url: "http://localhost/page?page=2",
      },
      sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
    });

    assertEquals(snapshot.type, "fetch-data");
    if (snapshot.type !== "fetch-data") {
      throw new Error("expected fetch-data snapshot");
    }
    assertEquals(snapshot.context.params, { slug: "one" });
    assertEquals(snapshot.context.query, "page=2");
  });
});
