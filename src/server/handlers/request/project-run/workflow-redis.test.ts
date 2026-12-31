import "#veryfront/schemas/_test-setup.ts";
import { VeryfrontError } from "#veryfront/errors";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  projectWorkflowRedisConfig,
  projectWorkflowRedisPrefix,
  projectWorkflowRedisUrl,
  projectWorkflowRetentionPrefix,
} from "./workflow-redis.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const reference = {
  version: 1 as const,
  projectId: id(1),
  environmentId: id(2),
  releaseId: id(3),
  deploymentId: id(4),
  configurationId: `configuration-${"a".repeat(64)}`,
};
const captured = {
  runtimeTargetKind: "environment" as const,
  runtimeTargetEnvironmentId: reference.environmentId,
  runtimeConfiguration: reference,
  canonicalRunId: id(5),
};

describe("workflow Redis scope", () => {
  it("uses the captured deployment and run for both stream and worker keys", () => {
    const prefix = `vf:workflow:project:${id(1)}:target:environment:environment:${id(2)}:branch::` +
      `release:${id(3)}:deployment:${id(4)}:configuration:${reference.configurationId}:run:${
        id(5)
      }:`;
    assertEquals(projectWorkflowRedisConfig(reference.projectId, captured), {
      prefix,
      streamKey: `${prefix}stream`,
      groupName: `${prefix}workers`,
    });
  });

  it("scopes retention to the project only for captured workflows", () => {
    assertEquals(projectWorkflowRetentionPrefix(id(1)), "vf:workflow:project:");
    assertEquals(projectWorkflowRetentionPrefix(id(1), captured), `vf:workflow:project:${id(1)}:`);
  });

  it("rejects malformed or mismatched run scopes before selecting a credential", () => {
    for (
      const target of [
        { ...captured, canonicalRunId: "invalid" },
        { ...captured, canonicalRunId: undefined },
        { ...captured, runtimeTargetEnvironmentId: id(6) },
        { ...captured, runtimeTargetBranchId: id(7) },
      ]
    ) {
      const expected = target.canonicalRunId === "invalid"
        ? "Invalid canonicalRunId"
        : "Captured workflow persistence scope mismatch";
      for (const resolve of [projectWorkflowRedisPrefix, projectWorkflowRedisUrl]) {
        const error = assertThrows(() => resolve(id(1), target), VeryfrontError) as VeryfrontError;
        assertEquals(error.detail, expected);
      }
    }
  });
});
