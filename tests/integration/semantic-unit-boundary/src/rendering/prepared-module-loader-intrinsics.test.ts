import "#veryfront/schemas/_test-setup.ts";

import { VeryfrontError } from "#veryfront/errors";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolve } from "#veryfront/compat/path";
import { createPreparedRenderModuleLoader } from "#veryfront/rendering/prepared-module-loader.ts";

const binding = () => ({
  projectId: "project",
  environmentId: "preview",
  sourceSnapshotId: "source-one",
  configurationId: "configuration-one",
  dependencySnapshotId: "dependencies-one",
  artifactId: "artifacts-one",
  frameworkId: "framework-one",
  runtimeId: "runtime-one",
  executionPolicyId: "policy-one",
});

describe("prepared render module loader intrinsic integration", () => {
  it("revokes through the captured promise constructor after project code replaces the global", async () => {
    const nativePromise = Promise;
    const started = nativePromise.withResolvers<void>();
    const release = nativePromise.withResolvers<void>();
    const loader = await createPreparedRenderModuleLoader({
      binding: binding(),
      projectDir: resolve("/prepared-project"),
      sources: {},
      packages: {
        slow: async () => {
          started.resolve();
          await release.promise;
          return {};
        },
      },
      maxEntries: 8,
    });
    const reference = { kind: "package", specifier: "slow" } as const;
    // One import is running, so revocation must construct a pending promise.
    const pending = loader.importModule(reference);
    await started.promise;
    let intercepted = 0;
    let quiesced: Promise<void> | undefined;
    try {
      globalThis.Promise = class extends nativePromise<unknown> {
        constructor(
          executor: (
            resolve: (value: unknown) => void,
            reject: (reason?: unknown) => void,
          ) => void,
        ) {
          intercepted++;
          super(executor);
        }
      } as PromiseConstructor;

      quiesced = loader.revoke();
      assertEquals(intercepted, 0);
    } finally {
      globalThis.Promise = nativePromise;
    }

    const error = await assertRejects(() => loader.importModule(reference), VeryfrontError);
    assertEquals(error instanceof VeryfrontError, true);
    release.resolve();
    await quiesced!;
    assertEquals(await pending, {});
  });
});
