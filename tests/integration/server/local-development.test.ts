import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withEnv } from "#veryfront/testing";
import { deleteEnv } from "#veryfront/platform/compat/process/env.ts";
import { installDevApprovalGate } from "#veryfront/tool/approval-dev-gate.ts";
import { runWithProjectEnv } from "#veryfront/server/project-env/storage.ts";
import { isLocalDevelopment } from "#veryfront/server/local-development.ts";

function clearRuntimeEnv() {
  for (
    const key of [
      "NODE_ENV",
      "PROXY_MODE",
      "VERYFRONT_HOST_DEDICATED_PROJECT_ID",
      "VERYFRONT_EXECUTOR_ALLOCATION_ID",
      "VERYFRONT_CLI_LOCAL_PROXY_MODE",
    ]
  ) deleteEnv(key);
}

describe("local development runtime", () => {
  it("follows the dev command lifecycle without environment defaults", async () => {
    await withEnv({}, () => {
      clearRuntimeEnv();
      assertEquals(isLocalDevelopment(), false);
      const dispose = installDevApprovalGate();
      try {
        assertEquals(isLocalDevelopment(), true);
      } finally {
        dispose();
      }
      assertEquals(isLocalDevelopment(), false);
      return Promise.resolve();
    });
  });

  it("requires the dev command even when development variables are present", async () => {
    clearRuntimeEnv();
    await withEnv({ NODE_ENV: "development", VERYFRONT_DEV_PORT: "3000" }, () => {
      assertEquals(isLocalDevelopment(), false);
      return Promise.resolve();
    });
  });

  it("excludes hosted process modes and project scopes", async () => {
    const dispose = installDevApprovalGate();
    try {
      const hosts: Record<string, string>[] = [
        { PROXY_MODE: "1" },
        { VERYFRONT_HOST_DEDICATED_PROJECT_ID: "<PROJECT_ID>" },
        { VERYFRONT_EXECUTOR_ALLOCATION_ID: "<ALLOCATION_ID>" },
      ];
      for (const host of hosts) {
        clearRuntimeEnv();
        await withEnv(host, () => {
          assertEquals(isLocalDevelopment(), false);
          return Promise.resolve();
        });
      }
      await withEnv({}, () => {
        clearRuntimeEnv();
        runWithProjectEnv({ NODE_ENV: "development" }, () => {
          assertEquals(isLocalDevelopment(), false);
        });
        assertEquals(isLocalDevelopment(), true);
        return Promise.resolve();
      });
    } finally {
      dispose();
    }
  });
});
