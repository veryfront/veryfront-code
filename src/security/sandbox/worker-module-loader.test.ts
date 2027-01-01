import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertExists, assertRejects } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import {
  MAX_WORKER_MODULE_SOURCE_BYTES,
  MAX_WORKER_RETAINED_MODULE_SOURCE_BYTES,
  type PreparedWorkerModule,
} from "./worker-types.ts";
import {
  getPreparedModuleRetentionStats,
  loadModule,
  loadPreparedModule,
} from "./worker-module-loader.ts";
import { serializeError } from "./worker-error-serialization.ts";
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


describe("worker module loader loadModule", () => {
  const tempFiles: string[] = [];

  afterEach(async () => {
    for (const f of tempFiles.splice(0)) {
      try {
        await Deno.remove(f);
      } catch {
        // ignore
      }
    }
  });

  it("imports a module from an absolute path and exposes its exports", async () => {
    const path = await Deno.makeTempFile({ suffix: ".mjs" });
    tempFiles.push(path);
    await Deno.writeTextFile(
      path,
      "export const value = 7;\nexport function GET() { return 'ok'; }\nexport default 'def';\n",
    );

    const mod = await loadModule(path);
    assertEquals(mod.value, 7);
    assertEquals(typeof mod.GET, "function");
    assertEquals((mod.GET as () => string)(), "ok");
    assertEquals(mod.default, "def");
  });

  it("caches the module so repeated loads return the same object", async () => {
    const path = await Deno.makeTempFile({ suffix: ".mjs" });
    tempFiles.push(path);
    await Deno.writeTextFile(path, "export const n = 1;\n");

    const first = await loadModule(path);
    const second = await loadModule(path);
    assert(first === second, "cached module should be referentially identical");
  });

  it("rejects when the module path does not exist", async () => {
    const missing = `${await Deno.makeTempDir()}/does-not-exist-${crypto.randomUUID()}.mjs`;
    await assertRejects(() => loadModule(missing));
  });

  it("rejects when the module has invalid syntax", async () => {
    const path = await Deno.makeTempFile({ suffix: ".mjs" });
    tempFiles.push(path);
    await Deno.writeTextFile(path, "export const = ;;; this is not valid js");

    await assertRejects(() => loadModule(path));
  });
});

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

  it("rejects modules without a canonical callable route export", async () => {
    const prepared = await prepareWorkerModule(
      "export const GET = 1; export function helper() {}",
    );

    await assertRejects(
      () =>
        loadPreparedModule(prepared, {
          logicalModuleId: "/routes/no-handler.ts",
          sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
        }),
      Error,
      "Prepared API route module import failed",
    );
  });

  it("accepts callable default and uppercase custom route exports", async () => {
    const prepared = await prepareWorkerModule(`
      export function PROPFIND() {}
      export default function route() {}
    `);
    const module = await loadPreparedModule(prepared, {
      logicalModuleId: "/routes/custom.ts",
      sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
    });

    assertEquals(typeof module.PROPFIND, "function");
    assertEquals(typeof module.default, "function");
  });

  it("caches by logical route and digest while keeping routes distinct", async () => {
    const counterKey = `__vf_prepared_counter_${crypto.randomUUID().replaceAll("-", "_")}`;
    const source = `
      globalThis[${JSON.stringify(counterKey)}] =
        (globalThis[${JSON.stringify(counterKey)}] ?? 0) + 1;
      export const evaluationCount = globalThis[${JSON.stringify(counterKey)}];
      export function GET() {}
    `;
    const prepared = await prepareWorkerModule(source);

    try {
      const first = await loadPreparedModule(prepared, {
        logicalModuleId: "/routes/one.ts",
        sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
      });
      const cached = await loadPreparedModule(prepared, {
        logicalModuleId: "/routes/one.ts",
        sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
      });
      const distinctRoute = await loadPreparedModule(prepared, {
        logicalModuleId: "/routes/two.ts",
        sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
      });

      assert(first === cached);
      assert(first !== distinctRoute);
      assertEquals(first.evaluationCount, 1);
      assertEquals(distinctRoute.evaluationCount, 2);
    } finally {
      delete (globalThis as Record<string, unknown>)[counterKey];
    }
  });

  it("includes env and source-policy semantics in module identity", async () => {
    const counterKey = `__vf_semantic_counter_${crypto.randomUUID().replaceAll("-", "_")}`;
    const source = `
      globalThis[${JSON.stringify(counterKey)}] =
        (globalThis[${JSON.stringify(counterKey)}] ?? 0) + 1;
      export const evaluationCount = globalThis[${JSON.stringify(counterKey)}];
      export function GET() {}
    `;
    const prepared = await prepareWorkerModule(source);

    try {
      const tenantA = await loadPreparedModule(prepared, {
        logicalModuleId: "/routes/semantic.ts",
        sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
        projectEnv: { TENANT: "a" },
      });
      const tenantB = await loadPreparedModule(prepared, {
        logicalModuleId: "/routes/semantic.ts",
        sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
        projectEnv: { TENANT: "b" },
      });

      assert(tenantA !== tenantB);
      assertEquals(tenantA.evaluationCount, 1);
      assertEquals(tenantB.evaluationCount, 2);
    } finally {
      delete (globalThis as Record<string, unknown>)[counterKey];
    }
  });

  it("redacts encoded source from data-module stacks", async () => {
    const sentinel = "VF_SENTINEL_SOURCE_MUST_NOT_LEAK_7f3b";
    const prepared = await prepareWorkerModule(`
      export function GET( { /* ${sentinel} */
    `);
    const error = await assertRejects(
      () =>
        loadPreparedModule(prepared, {
          logicalModuleId: "/routes/private-source.ts",
          sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
        }),
      Error,
      "Prepared API route module import failed",
    );
    const serialized = serializeError(error, prepared.sha256);
    const serializedText = JSON.stringify(serialized);

    assertExists(serialized.stack);
    assert(!serializedText.includes("data:text/javascript"));
    assert(!serializedText.includes(sentinel));
    assert(
      serializedText.includes(`vf-api:${prepared.sha256}:`),
      serializedText,
    );
  });

  it("rejects before import when aggregate retained source reaches its cap", async () => {
    const before = getPreparedModuleRetentionStats();
    let remaining = MAX_WORKER_RETAINED_MODULE_SOURCE_BYTES -
      before.sourceBytes;
    const prefix = "export function GET() {}\n/*";
    const suffix = "*/";
    const minimumSourceBytes = prefix.length + suffix.length;
    let moduleIndex = 0;

    while (remaining >= minimumSourceBytes) {
      const sourceBytes = Math.min(
        MAX_WORKER_MODULE_SOURCE_BYTES,
        remaining,
      );
      const source = prefix +
        "x".repeat(sourceBytes - minimumSourceBytes) +
        suffix;
      await loadPreparedModule(await prepareWorkerModule(source), {
        logicalModuleId: `/routes/capacity-${moduleIndex++}.ts`,
        sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
      });
      remaining -= sourceBytes;
    }

    const extra = await prepareWorkerModule("export function GET() {}");
    await assertRejects(
      () =>
        loadPreparedModule(extra, {
          logicalModuleId: "/routes/over-capacity.ts",
          sourceIntegrationPolicy: TEST_SOURCE_INTEGRATION_POLICY,
        }),
      Error,
      "retention capacity exceeded",
    );
    assertEquals(
      getPreparedModuleRetentionStats().sourceBytes,
      MAX_WORKER_RETAINED_MODULE_SOURCE_BYTES - remaining,
    );
  });
});
