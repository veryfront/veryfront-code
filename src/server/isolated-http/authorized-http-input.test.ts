import "#veryfront/schemas/_test-setup.ts";
import { FakeTime } from "#std/testing/time";
import { EXECUTOR_MAX_TIMEOUT_MS } from "#veryfront/agent/executor/protocol.ts";
import { assertEquals, assertNotEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { buildAuthorizedHttpInput, isHttpSourceToken } from "./authorized-http-input.ts";

const binding = { projectId: "project-a", releaseId: "release-a", environmentId: "env-a" };
const configuration = {
  ...binding,
  projectSlug: "project-a",
  environmentName: "production",
  configurationId: "config-a",
  variables: {},
};
const session = {
  expectedBrokerInstanceId: "broker-a",
  allocator: {} as never,
  connectTransport: (() => {}) as never,
};

describe("authorized HTTP input", () => {
  it("accepts only bounded printable source credentials", () => {
    assertEquals(isHttpSourceToken("a.b-c_d"), true);
    assertEquals(isHttpSourceToken("x".repeat(8192)), true);
    for (const value of ["", "x".repeat(8193), "a b", "a\nb", "é", undefined, 1]) {
      assertEquals(isHttpSourceToken(value), false);
    }
  });

  it("binds one project release to the image and runs the lifetime from authorization end", () => {
    using time = new FakeTime(1_000_000);
    time.tick(40);
    const input = buildAuthorizedHttpInput({
      binding,
      image: "registry.example/app@sha256:" + "a".repeat(64),
      configuration,
      session,
      requestedAt: 1_000_000,
      prepareMs: 30_000,
      lifetimeMs: 75_000,
    });
    const owner = { scopeKind: "project", projectId: "project-a" };
    const source = { type: "release", releaseId: "release-a" };
    assertEquals(input.session.expectedImage, "registry.example/app@sha256:" + "a".repeat(64));
    assertEquals(input.session.expectedBrokerInstanceId, "broker-a");
    assertEquals(input.session.request.owner, owner);
    assertEquals(input.session.request.source, source);
    assertEquals(input.session.request.requestedAt, 1_000_000);
    assertEquals(input.session.request.prepareDeadlineAt, 1_000_040 + 30_000);
    assertEquals(input.session.request.hardDeadlineAt, 1_000_040 + 75_000);
    assertNotEquals(input.session.request.allocationId, input.session.request.invocationId);
    assertEquals(input.installation, {
      version: 1,
      mode: "http",
      owner,
      source,
      root: "project",
      environmentId: "env-a",
      configurationId: "config-a",
    });
    assertEquals(input.configuration, configuration);
  });

  it("keeps the whole allocation, authorization included, within the executor bound", () => {
    using time = new FakeTime(1_000_000);
    time.tick(EXECUTOR_MAX_TIMEOUT_MS - 10);
    const { request } = buildAuthorizedHttpInput({
      binding,
      image: "registry.example/app@sha256:" + "a".repeat(64),
      configuration,
      session,
      requestedAt: 1_000_000,
      prepareMs: 30_000,
      lifetimeMs: 75_000,
    }).session;
    assertEquals(request.hardDeadlineAt, 1_000_000 + EXECUTOR_MAX_TIMEOUT_MS);
    assertEquals(request.prepareDeadlineAt, request.hardDeadlineAt);
  });
});
