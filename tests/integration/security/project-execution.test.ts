import "#veryfront/schemas/_test-setup.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { withEnv } from "#veryfront/testing/deno-compat.ts";
import { toolTestAdmissionError } from "#veryfront/server/handlers/request/tool-test-operations.ts";
import { isDeno } from "#veryfront/platform/compat/runtime.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { resolveProjectExecution } from "#veryfront/security/project-execution.ts";
import {
  __setCompiledBinaryForTests,
  __setFrameworkResolverForTests,
} from "#veryfront/security/sandbox/isolation-capability.ts";
import { __resetPoolForTests } from "#veryfront/security/sandbox/worker-pool.ts";

const RUNNER_SETTINGS: Record<string, string> = {
  WORKER_ISOLATION_ENABLED: "1",
  WORKER_ISOLATION_API: "1",
  WORKER_ISOLATION_PROCESS: "1",
  WORKER_ISOLATION_PROCESS_LAUNCHER: "/usr/bin/env",
};

const shared = { config: {}, prepareHostedConfigContext: () => {} };

async function configure(settings: Record<string, string | undefined>): Promise<void> {
  for (const key of Object.keys(RUNNER_SETTINGS)) {
    const value = settings[key];
    if (value === undefined) deleteEnv(key);
    else setEnv(key, value);
  }
  await __resetPoolForTests();
}

describe("security/project-execution", () => {
  beforeEach(() => configure(RUNNER_SETTINGS));
  afterEach(async () => {
    __setCompiledBinaryForTests(undefined);
    __setFrameworkResolverForTests(undefined);
    await configure({});
  });

  it("sends API routes of a shared runtime to the runner", { ignore: !isDeno }, () => {
    assertEquals(resolveProjectExecution(shared, "api-route"), "runner");
  });

  for (const missing of Object.keys(RUNNER_SETTINGS)) {
    it(`refuses without ${missing}`, async () => {
      await configure({ ...RUNNER_SETTINGS, [missing]: undefined });
      assertEquals(resolveProjectExecution(shared, "api-route"), "refuse");
    });
  }

  it("refuses with a launcher that is not an absolute path", async () => {
    await configure({ ...RUNNER_SETTINGS, WORKER_ISOLATION_PROCESS_LAUNCHER: "env" });
    assertEquals(resolveProjectExecution(shared, "api-route"), "refuse");
  });

  it("refuses in a build that cannot prepare isolated routes", () => {
    __setCompiledBinaryForTests(true);
    __setFrameworkResolverForTests(() => {
      throw new Error("not embedded");
    });
    assertEquals(resolveProjectExecution(shared, "api-route"), "refuse");
  });

  it("refuses a context whose config is not resolved", () => {
    const { config: _config, ...unresolved } = shared;
    assertEquals(resolveProjectExecution(unresolved, "api-route"), "refuse");
  });

  for (const [name, settings] of [["on", RUNNER_SETTINGS], ["off", {}]] as const) {
    it(`leaves a runtime that may run project code alone with the settings ${name}`, async () => {
      await configure(settings);
      for (
        const context of [
          { ...shared, allowHostProjectCodeExecution: true },
          { ...shared, isLocalProject: true },
          { config: {} },
          undefined,
        ]
      ) {
        assertEquals(resolveProjectExecution(context, "api-route"), "host");
      }
    });
  }
});

describe("isolated tool tests", () => {
  it("admits a signed caller only on a configured project runner", async () => {
    const shared = { prepareHostedConfigContext: () => ({}), config: {} };
    const operations = ["github__list_issues"];
    try {
      await withEnv({
        WORKER_ISOLATION_ENABLED: "1",
        WORKER_ISOLATION_AGENTS: "1",
        WORKER_ISOLATION_PROCESS: "1",
        WORKER_ISOLATION_PROCESS_LAUNCHER: "/runner",
      }, async () => {
        await __resetPoolForTests();
        assertEquals(
          toolTestAdmissionError(shared, operations, "caller"),
          isDeno ? undefined : "Tool integration operations require an isolated project process.",
        );
        assertEquals(
          toolTestAdmissionError(shared, operations, " "),
          "Tool integration operations require a signed caller or run creator.",
        );
        assertEquals(
          toolTestAdmissionError(
            { ...shared, allowHostProjectCodeExecution: true },
            operations,
            "caller",
          ),
          "Tool integration operations require an isolated project process.",
        );
        assertEquals(
          toolTestAdmissionError({ ...shared, config: undefined }, operations, "caller"),
          "Tool integration operations require an isolated project process.",
        );
      });
    } finally {
      await __resetPoolForTests();
    }
  });
});
