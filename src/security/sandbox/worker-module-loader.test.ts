import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { MAX_WORKER_MODULE_SOURCE_BYTES, type PreparedWorkerModule } from "./worker-types.ts";
import { getPreparedModuleRetentionStats, loadPreparedModule } from "./worker-module-loader.ts";
import { encodeSandboxBytesAsHex } from "./worker-byte-encoding.ts";

const TEST_SOURCE_INTEGRATION_POLICY = {
  schemaVersion: 1,
  mode: "unrestricted",
} as const;

async function prepareWorkerModule(
  source: string,
): Promise<PreparedWorkerModule> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(source),
  );
  return {
    source,
    sha256: encodeSandboxBytesAsHex(new Uint8Array(digest)),
  };
}

describe("worker module loader prepared modules", () => {
  it("requires an explicit source integration policy", async () => {
    const prepared = await prepareWorkerModule("export function GET() {}");

    await assertRejects(
      () =>
        loadPreparedModule(prepared, {
          logicalModuleId: "/routes/missing-policy.ts",
        } as never),
      TypeError,
      "source integration policy",
    );
  });

  it("rejects non-lowercase and mismatched SHA-256 identities", async () => {
    const before = getPreparedModuleRetentionStats();
    const source = "export function GET() {}";
    const prepared = await prepareWorkerModule(source);

    await assertRejects(
      () =>
        loadPreparedModule(
          { source, sha256: prepared.sha256.toUpperCase() },
          {
            logicalModuleId: "/routes/uppercase.ts",
            sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
          },
        ),
      TypeError,
      "Invalid worker request module",
    );
    await assertRejects(
      () =>
        loadPreparedModule(
          { source, sha256: "0".repeat(64) },
          {
            logicalModuleId: "/routes/mismatch.ts",
            sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
          },
        ),
      TypeError,
      "digest mismatch",
    );
    assertEquals(getPreparedModuleRetentionStats(), before);
  });

  it("enforces the prepared source limit in UTF-8 bytes", async () => {
    const oversizedSource = "é".repeat(
      Math.floor(MAX_WORKER_MODULE_SOURCE_BYTES / 2) + 1,
    );

    await assertRejects(
      () =>
        loadPreparedModule(
          { source: oversizedSource, sha256: "0".repeat(64) },
          {
            logicalModuleId: "/routes/oversized.ts",
            sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
          },
        ),
      TypeError,
      "Invalid worker request module",
    );
  });
});
