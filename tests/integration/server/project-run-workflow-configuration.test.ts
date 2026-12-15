import {
  runWithProjectEnv,
  runWithTrustedProjectEnv,
} from "#veryfront/server/project-env/storage.ts";
import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  projectWorkflowRedisPrefix,
  projectWorkflowRedisUrl,
  projectWorkflowRetentionPrefix,
} from "#veryfront/server/handlers/request/project-run-execute.handler.ts";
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
  it("selects only the captured project's persistence URL and never host fallback", () => {
    const previous = Deno.env.get("REDIS_URL");
    Deno.env.set("REDIS_URL", "redis://host-private.invalid");
    try {
      const identity = { projectId: id(1), environmentId: id(2) };
      assertEquals(
        runWithTrustedProjectEnv(
          { REDIS_URL: "redis://captured-a.invalid" },
          identity,
          () => projectWorkflowRedisUrl(id(1), scope),
        ),
        "redis://captured-a.invalid",
      );
      assertEquals(
        runWithTrustedProjectEnv({}, identity, () => projectWorkflowRedisUrl(id(1), scope)),
        undefined,
      );
      assertThrows(() =>
        runWithProjectEnv(
          { REDIS_URL: "redis://untrusted.invalid" },
          () => projectWorkflowRedisUrl(id(1), scope),
        )
      );
      assertThrows(() =>
        runWithTrustedProjectEnv({ REDIS_URL: "redis://foreign.invalid" }, {
          projectId: id(99),
          environmentId: id(2),
        }, () => projectWorkflowRedisUrl(id(1), scope))
      );
    } finally {
      if (previous === undefined) Deno.env.delete("REDIS_URL");
      else Deno.env.set("REDIS_URL", previous);
    }
  });

  it("sweeps captured stores only within the captured project's namespace", () => {
    assertEquals(projectWorkflowRetentionPrefix(id(1)), "vf:workflow:project:");
    const captured = projectWorkflowRetentionPrefix(id(1), scope);
    assertEquals(captured, `vf:workflow:project:${id(1)}:`);
    assertStringIncludes(projectWorkflowRedisPrefix(id(1), scope), captured);
  });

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
