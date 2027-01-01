import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  snapshotAppRouteWorkerRequest,
  snapshotFetchDataWorkerRequest,
  snapshotRouteMethodsWorkerRequest,
} from "./worker-route-data-request.ts";

const sourceIntegrationPolicy = { schemaVersion: 1, mode: "unrestricted" } as const;

describe("worker route and data request snapshots", () => {
  it("only enables MCP discovery for an explicit boolean true", () => {
    const route = {
      type: "execute-app-route",
      id: "route-mcp",
      module: { source: "export function GET() {}", sha256: "a".repeat(64) },
      modulePath: "/project/app/api/route.ts",
      method: "GET",
      request: { url: "http://localhost/api", method: "GET", headers: [], body: null },
      params: {},
      projectDir: "/project",
      applicationIdentity: null,
      sourceIntegrationPolicy,
    };

    for (const mcpDiscovery of [true, false]) {
      const payload = { ...route, mcpDiscovery };
      assertEquals(
        snapshotAppRouteWorkerRequest(payload, payload).mcpDiscovery,
        mcpDiscovery || undefined,
      );
    }
    const invalid = { ...route, mcpDiscovery: "true" };
    assertThrows(
      () => snapshotAppRouteWorkerRequest(invalid, invalid),
      TypeError,
      "Invalid worker request mcpDiscovery",
    );
  });

  it("limits the requested route method to 64 characters", () => {
    const request = {
      type: "inspect-api-route-methods",
      id: "route-method",
      module: { source: "export function GET() {}", sha256: "a".repeat(64) },
      modulePath: "/project/app/api/route.ts",
      projectDir: "/project",
      sourceIntegrationPolicy,
      requestedMethod: "A".repeat(64),
    };

    const snapshot = snapshotRouteMethodsWorkerRequest(request, request);
    assertEquals(snapshot.requestedMethod, request.requestedMethod);
    assertEquals(snapshot.includeFrameworkOptions, undefined);

    const oversized = { ...request, requestedMethod: "A".repeat(65) };
    assertThrows(
      () => snapshotRouteMethodsWorkerRequest(oversized, oversized),
      TypeError,
      "Invalid worker request requestedMethod",
    );
  });

  it("preserves supported data function selections and rejects unknown ones", () => {
    const request = {
      type: "fetch-data",
      id: "fetch-data",
      modulePath: "/project/page.ts",
      context: {
        params: {},
        query: "",
        request: {
          url: "http://localhost/page",
          method: "GET",
          headers: [],
          body: null,
        },
        url: "http://localhost/page",
      },
      sourceIntegrationPolicy,
    };

    for (const select of ["server-preferred", "static-preferred", "static-only"]) {
      const payload = { ...request, select };
      assertEquals(snapshotFetchDataWorkerRequest(payload, payload).select, select);
    }

    const invalid = { ...request, select: "server-only" };
    assertThrows(
      () => snapshotFetchDataWorkerRequest(invalid, invalid),
      TypeError,
      "Invalid worker request select",
    );
  });
});
