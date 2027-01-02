import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { MAX_PROJECT_WORK_JSON_BYTES, PROJECT_WORK_KINDS } from "./worker-types.ts";
import { snapshotRunWorkRequest } from "./worker-work-request.ts";

function workRequest(overrides: Record<string, unknown> = {}) {
  return {
    type: "run-work",
    id: "work-request",
    kind: "task",
    module: { source: "export const task = {};", sha256: "a".repeat(64) },
    input: "{}",
    timeoutMs: 30_000,
    sourceIntegrationPolicy: { schemaVersion: 1, mode: "unrestricted" },
    ...overrides,
  };
}

function snapshot(overrides: Record<string, unknown> = {}) {
  const request = workRequest(overrides);
  return snapshotRunWorkRequest(request, request);
}

describe("worker work request snapshots", () => {
  it("preserves every supported work kind and rejects unknown kinds", () => {
    for (const kind of PROJECT_WORK_KINDS) {
      assertEquals(snapshot({ kind }).kind, kind);
    }
    for (const kind of ["unknown", "", undefined, null, 1]) {
      assertThrows(() => snapshot({ kind }), TypeError, "Invalid worker request kind");
    }
  });

  it("requires a positive safe integer timeout", () => {
    for (const timeoutMs of [1, Number.MAX_SAFE_INTEGER]) {
      assertEquals(snapshot({ timeoutMs }).timeoutMs, timeoutMs);
    }
    for (const timeoutMs of [0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "1"]) {
      assertThrows(() => snapshot({ timeoutMs }), TypeError, "Invalid worker request timeoutMs");
    }
  });

  it("bounds input by UTF-8 bytes while leaving JSON parsing to the handler", () => {
    assertEquals(snapshot({ input: "" }).input, "");
    assertEquals(snapshot({ input: "not json" }).input, "not json");
    const input = "é".repeat(MAX_PROJECT_WORK_JSON_BYTES / 2);
    assertEquals(snapshot({ input }).input.length, input.length);
    assertThrows(
      () => snapshot({ input: input + "a" }),
      TypeError,
      "Invalid worker request input",
    );
    assertThrows(() => snapshot({ input: {} }), TypeError, "Invalid worker request input");
  });

  it("copies optional environment fields without retaining the source object", () => {
    const environment = { projectId: "project", projectSlug: "slug", environmentId: "staging" };
    const projectEnv = { REGION: "north" };
    const result = snapshot({ environment, projectEnv, consoleLevelMask: 0 });
    environment.projectId = "changed";
    projectEnv.REGION = "south";
    assertEquals(result.environment, {
      projectId: "project",
      projectSlug: "slug",
      environmentId: "staging",
    });
    assertEquals(result.projectEnv?.REGION, "north");
    assertEquals(result.consoleLevelMask, 0);
    assertEquals(snapshot().environment, undefined);
    assertEquals(snapshot({ environment: undefined }).environment, undefined);
    assertEquals(snapshot({ environment: {} }).environment, {});
  });

  it("rejects malformed or unexpected environment fields", () => {
    for (const environment of [null, [], { unexpected: "value" }, { projectId: 1 }]) {
      assertThrows(() => snapshot({ environment }), TypeError, "Invalid worker request");
    }
    assertThrows(
      () => snapshot({ environment: { projectId: "a".repeat(257) } }),
      TypeError,
      "Invalid worker request projectId",
    );
  });

  it("requires the policy and rejects unexpected payload fields", () => {
    const request = workRequest();
    const { sourceIntegrationPolicy: _policy, ...missingPolicy } = request;
    assertThrows(
      () => snapshotRunWorkRequest(missingPolicy, missingPolicy),
      TypeError,
      "Invalid source integration policy manifest",
    );
    assertThrows(() => snapshot({ unexpected: true }), TypeError, "Invalid worker request payload");
    assertThrows(() => snapshot({ id: "" }), TypeError, "Invalid worker request id");
  });
});
