import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { projectWorkflowRedisPrefix } from "./project-run-execute.handler.ts";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const reference = {
  version: 1 as const,
  projectId: id(1),
  environmentId: id(2),
  releaseId: id(3),
  deploymentId: id(4),
  configurationId: `configuration-${"a".repeat(64)}`,
};
const scope = {
  runtimeTargetKind: "environment" as const,
  runtimeTargetEnvironmentId: id(2),
  canonicalRunId: id(5),
  runtimeConfiguration: reference,
};
describe("captured workflow persistence scope", () => {
  it("keeps legacy namespaces unchanged", () => {
    assertEquals(
      projectWorkflowRedisPrefix("project"),
      "vf:workflow:project:project:target:main_branch:environment::branch::",
    );
  });
  it("binds immutable capture and canonical run", () => {
    const prefix = projectWorkflowRedisPrefix(id(1), scope);
    assertStringIncludes(prefix, reference.configurationId);
    assertStringIncludes(prefix, id(5));
    assertNotEquals(prefix, projectWorkflowRedisPrefix(id(1), { ...scope, canonicalRunId: id(6) }));
    assertNotEquals(
      prefix,
      projectWorkflowRedisPrefix(id(1), {
        ...scope,
        runtimeConfiguration: { ...reference, configurationId: `configuration-${"b".repeat(64)}` },
      }),
    );
    assertNotEquals(
      prefix,
      projectWorkflowRedisPrefix(id(1), {
        ...scope,
        runtimeConfiguration: { ...reference, deploymentId: id(7) },
      }),
    );
  });
  it("reuses its captured namespace across attempt changes", () => {
    const first = { ...scope, executionAttemptId: id(8) },
      resumed = { ...scope, executionAttemptId: id(9) };
    assertEquals(
      projectWorkflowRedisPrefix(id(1), first),
      projectWorkflowRedisPrefix(id(1), resumed),
    );
  });
  for (
    const changed of [
      { ...scope, canonicalRunId: undefined },
      { ...scope, runtimeTargetKind: "main_branch" },
      { ...scope, runtimeTargetEnvironmentId: id(99) },
      { ...scope, runtimeTargetBranchId: id(99) },
      { ...scope, runtimeConfiguration: { ...reference, projectId: id(99) } },
    ]
  ) {
    it("refuses absent or inconsistent captured namespace identity", () =>
      assertThrows(() => projectWorkflowRedisPrefix(id(1), changed as typeof scope)));
  }
});
