import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import {
  clearEnvFileValueSources,
  markEnvFileValue,
} from "#veryfront/platform/compat/process/env.ts";
import {
  HOST_ASSIGNED_PROJECTS_ONLY_ENV,
  HOST_DEDICATED_PROJECT_ENV,
  HOST_PROJECT_EXECUTION_OVERRIDE_ENV,
  HOST_SHARED_ACCOUNT_AGENTS_ENV,
  isAssignedToHost,
  isHostDedicatedProjectConfigured,
  isHostedServer,
  isHostProjectExecutionOverrideEnabled,
  isHostSharedAccountAgentsEnabled,
  readHostDedicatedProjectId,
  readHostProjectAssignment,
  resolveHostSharedAccountAgents,
} from "./host-execution-policy.ts";

describe("security/host-execution-policy operator override", () => {
  it("names the operator-owned environment variable", () => {
    assertEquals(
      HOST_PROJECT_EXECUTION_OVERRIDE_ENV,
      "VERYFRONT_HOST_ALLOW_PROJECT_EXECUTION",
      "the override name is operator-facing and must stay stable",
    );
  });

  it("denies execution when the override is absent", () => {
    assertEquals(
      isHostProjectExecutionOverrideEnabled(undefined),
      false,
      "an unset override must leave the shared runtime denied",
    );
  });

  it("grants execution for accepted affirmative values", () => {
    for (const value of ["1", "true", "yes", "on", " TRUE ", "On"]) {
      assertEquals(
        isHostProjectExecutionOverrideEnabled(value),
        true,
        `"${value}" should grant host project execution`,
      );
    }
  });

  it("fails closed for negative, empty, and unrecognized values", () => {
    for (const value of ["", " ", "0", "false", "no", "off", "maybe", "2", "enabled"]) {
      assertEquals(
        isHostProjectExecutionOverrideEnabled(value),
        false,
        `"${value}" must not grant host project execution`,
      );
    }
  });

  it("reads the host environment when no value is supplied", async () => {
    // Exercises the default parameter, which production uses. Every other case
    // passes the value explicitly, so without this the getHostEnv path is
    // never executed and the wiring could silently break.
    await withEnv({ [HOST_PROJECT_EXECUTION_OVERRIDE_ENV]: "1" }, () => {
      assertEquals(
        isHostProjectExecutionOverrideEnabled(),
        true,
        "the override must be readable from the host environment",
      );
      return Promise.resolve();
    });

    await withEnv({ [HOST_PROJECT_EXECUTION_OVERRIDE_ENV]: "0" }, () => {
      assertEquals(
        isHostProjectExecutionOverrideEnabled(),
        false,
        "a negative host value must fail closed",
      );
      return Promise.resolve();
    });
  });

  it("uses the host environment rather than project env", async () => {
    // getHostEnv deliberately bypasses the project env overlay, so a project
    // environment variable of the same name cannot grant host execution. A
    // competing project scope has to be registered for that to mean anything.
    await withEnv({ [HOST_PROJECT_EXECUTION_OVERRIDE_ENV]: "0" }, () => {
      runWithProjectEnv({ [HOST_PROJECT_EXECUTION_OVERRIDE_ENV]: "1" }, () => {
        assertEquals(
          isHostProjectExecutionOverrideEnabled(),
          false,
          "a project env value must never grant host-realm project execution",
        );
      });
      return Promise.resolve();
    });

    await withEnv({ [HOST_PROJECT_EXECUTION_OVERRIDE_ENV]: "1" }, () => {
      runWithProjectEnv({ [HOST_PROJECT_EXECUTION_OVERRIDE_ENV]: "0" }, () => {
        assertEquals(
          isHostProjectExecutionOverrideEnabled(),
          true,
          "the host grant must still win while a project overlay is active",
        );
      });
      return Promise.resolve();
    });
  });
});

describe("security/host-execution-policy tenant pin", () => {
  it("reads the host environment but ignores values copied from a project env file", async () => {
    const projectId = "10000000-1000-4000-8000-10000000000a";
    await withEnv({ [HOST_DEDICATED_PROJECT_ENV]: projectId }, () => {
      assertEquals(readHostDedicatedProjectId(), projectId);
      markEnvFileValue(HOST_DEDICATED_PROJECT_ENV);
      try {
        assertEquals(readHostDedicatedProjectId(), undefined);
      } finally {
        clearEnvFileValueSources();
      }
      return Promise.resolve();
    });
  });
});

describe("security/host-execution-policy assigned projects", () => {
  const pinned = "10000000-1000-4000-8000-10000000000a";
  const other = "20000000-2000-4000-8000-20000000000b";
  const linked = "30000000-3000-4000-8000-30000000000c";
  const unlinked = "40000000-4000-4000-8000-40000000000d";

  it("limits nothing unless the operator turns it on", () => {
    for (const value of [undefined, "", "0", "false", "no", " OFF "]) {
      assertEquals(readHostProjectAssignment(true, value, pinned, linked), undefined);
    }
  });

  it("reads the pinned project and the well-formed linked environments", () => {
    for (const value of ["1", "true", "yes", " ON "]) {
      assertEquals(
        readHostProjectAssignment(true, value, pinned, ` ${linked.toUpperCase()} ,,nope`),
        { projectId: pinned, environmentIds: [linked], ignoredEnvironments: 1 },
      );
    }
    assertEquals(readHostProjectAssignment(true, "1", pinned, "")?.environmentIds, []);
  });

  it("refuses to start when the limit cannot be applied", () => {
    assertThrows(() => readHostProjectAssignment(true, "maybe", pinned, linked), Error, "1 or 0");
    assertThrows(() => readHostProjectAssignment(false, "1", pinned, linked), Error, "proxy mode");
    // No usable pin: `readHostDedicatedProjectId` drops malformed ones.
    assertThrows(() => readHostProjectAssignment(true, "1"), Error, HOST_DEDICATED_PROJECT_ENV);
  });

  it("ignores a value copied from a project env file", async () => {
    await withEnv({
      [HOST_ASSIGNED_PROJECTS_ONLY_ENV]: "1",
      [HOST_DEDICATED_PROJECT_ENV]: pinned,
    }, () => {
      assertEquals(readHostProjectAssignment(true)?.projectId, pinned);
      markEnvFileValue(HOST_ASSIGNED_PROJECTS_ONLY_ENV);
      try {
        assertEquals(readHostProjectAssignment(true), undefined);
      } finally {
        clearEnvFileValueSources();
      }
      return Promise.resolve();
    });
  });

  it("assigns the pinned project and linked environments only", () => {
    const assignment = { projectId: pinned, environmentIds: [linked], ignoredEnvironments: 1 };
    const cases: Array<[string | undefined, string | undefined, boolean]> = [
      [pinned, undefined, true],
      [pinned.toUpperCase(), unlinked, true],
      [other, linked, true],
      [other, linked.toUpperCase(), true],
      [other, unlinked, false],
      [other, undefined, false],
      [undefined, linked, false],
      [undefined, undefined, false],
      ["", linked, false],
      ["project-a", linked, false],
    ];
    for (const [project, environment, expected] of cases) {
      assertEquals(
        isAssignedToHost(assignment, project, environment),
        expected,
        `${project} ${environment}`,
      );
    }
  });
});

describe("security/host-execution-policy shared account agents", () => {
  it("is off unless the host environment opts in", () => {
    assertEquals(HOST_SHARED_ACCOUNT_AGENTS_ENV, "VERYFRONT_HOST_SHARED_ACCOUNT_AGENTS");
    for (const value of ["1", "true", " ON "]) {
      assertEquals(isHostSharedAccountAgentsEnabled(value), true);
    }
    for (const value of [undefined, "", "0", "false", "maybe"]) {
      assertEquals(isHostSharedAccountAgentsEnabled(value), false);
    }
  });

  it("reads the host environment but ignores values copied from a project env file", async () => {
    await withEnv({ [HOST_SHARED_ACCOUNT_AGENTS_ENV]: "1" }, () => {
      assertEquals(isHostSharedAccountAgentsEnabled(), true);
      markEnvFileValue(HOST_SHARED_ACCOUNT_AGENTS_ENV);
      try {
        assertEquals(isHostSharedAccountAgentsEnabled(), false);
      } finally {
        clearEnvFileValueSources();
      }
      return Promise.resolve();
    });
  });
});

describe("security/host-execution-policy shared account agents posture", () => {
  it("applies only without any tenant pin and with project execution", () => {
    assertEquals(resolveHostSharedAccountAgents(true, true, false, false), "off");
    assertEquals(resolveHostSharedAccountAgents(true, true, true, false), "enabled");
    assertEquals(
      resolveHostSharedAccountAgents(false, true, true, false),
      "ignored: no project execution",
    );
    assertEquals(resolveHostSharedAccountAgents(true, true, true, true), "ignored: tenant pin");
    // A single-project runtime cannot load another project's release.
    assertEquals(
      resolveHostSharedAccountAgents(true, false, true, false),
      "ignored: not a shared runtime",
    );
  });

  it("treats a malformed pin as a pin", () => {
    assertEquals(isHostDedicatedProjectConfigured(undefined), false);
    for (const value of ["", "proj-1", "10000000-1000-4000-8000-10000000000a"]) {
      assertEquals(isHostDedicatedProjectConfigured(value), true);
    }
  });

  it("parses settings with intrinsics captured at load", () => {
    const { trim, toLowerCase } = String.prototype;
    String.prototype.trim = () => "1";
    String.prototype.toLowerCase = () => "1";
    try {
      assertEquals(isHostSharedAccountAgentsEnabled("false"), false);
      assertEquals(isHostProjectExecutionOverrideEnabled("off"), false);
      assertEquals(readHostDedicatedProjectId("not-a-project"), undefined);
    } finally {
      String.prototype.trim = trim;
      String.prototype.toLowerCase = toLowerCase;
    }
  });
});

describe("security/host-execution-policy hosted server", () => {
  for (
    const [name, env, expected] of [
      ["a self-hosted server", {}, false],
      ["proxy mode that is off", { PROXY_MODE: "0" }, false],
      ["proxy mode", { PROXY_MODE: "1" }, true],
      ["the CLI's own proxy mode", { PROXY_MODE: "1", VERYFRONT_CLI_LOCAL_PROXY_MODE: "1" }, false],
      ["a pinned project", { [HOST_DEDICATED_PROJECT_ENV]: "project" }, true],
      ["a process started for one project", { VERYFRONT_EXECUTOR_ALLOCATION_ID: "test" }, true],
    ] as const
  ) {
    it(`${expected ? "recognizes" : "excludes"} ${name}`, async () => {
      const hosted = await withEnv({ ...env }, () => Promise.resolve(isHostedServer()));
      assertEquals(hosted, expected);
    });
  }
});
