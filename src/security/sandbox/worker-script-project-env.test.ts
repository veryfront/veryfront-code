import "#veryfront/schemas/_test-setup.ts";
import { assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { snapshotWorkerRequest } from "./worker-script.ts";

describe("worker request projectEnv", () => {
  it("limits keys and values together to 1 MiB of UTF-8", () => {
    const request = {
      type: "inspect-api-route-methods",
      id: "env-budget",
      module: { source: "export {};", sha256: "a".repeat(64) },
      modulePath: "/project/app/api/route.ts",
      projectDir: "/project",
      sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
      projectEnv: { A: "é".repeat(256 * 1024), B: "x".repeat(512 * 1024 - 2) },
    };

    snapshotWorkerRequest(request);
    request.projectEnv.B += "x";
    assertThrows(() => snapshotWorkerRequest(request), TypeError, "projectEnv");
  });
});
