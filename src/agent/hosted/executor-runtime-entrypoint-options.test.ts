import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/platform/compat/process.ts";
import { startExecutorRuntimeEntrypoint } from "./executor-runtime-entrypoint.ts";

it("executor profile rejects invalid JavaScript values before bootstrap access", async () => {
  for (const mode of ["project-tool", "", null, false, 1, {}]) {
    let accesses = 0;
    const input = {
      mode,
      environment: {
        get() {
          accesses++;
          return undefined;
        },
      },
      readArtifact() {
        accesses++;
        throw new Error("Unexpected artifact access");
      },
      readKey() {
        accesses++;
        throw new Error("Unexpected key access");
      },
    } as unknown as Parameters<typeof startExecutorRuntimeEntrypoint>[0];
    await assertRejects(
      () => startExecutorRuntimeEntrypoint(input),
      TypeError,
      "Invalid executor installation profile",
    );
    assertEquals(accesses, 0);
  }
});

it("custom HTTP factories are refused outside the HTTP profile before bootstrap authority", async () => {
  for (const mode of [undefined, "runtime", "project-tools", "project-runs"] as const) {
    let accesses = 0;
    const options = {
      mode,
      createHttpRuntime: () => {
        throw new Error("Must not create runtime");
      },
      environment: {
        get() {
          accesses++;
          return undefined;
        },
      },
    };
    await assertRejects(
      () => startExecutorRuntimeEntrypoint(options),
      TypeError,
      "HTTP runtime factory requires the HTTP profile",
    );
    assertEquals(accesses, 0);
  }
});

it("agent runtime profile refuses an invalid docs origin before bootstrap access", async () => {
  for (const value of ["http://x", "https://veryfront.org/docs"]) {
    const modes: ("runtime" | undefined)[] = [undefined, "runtime"];
    for (const mode of modes) {
      let accesses = 0;
      setEnv("VERYFRONT_DOCS_ORIGIN", value);
      try {
        await assertRejects(
          () =>
            startExecutorRuntimeEntrypoint({
              mode,
              environment: {
                get() {
                  accesses++;
                  return undefined;
                },
              },
            }),
          TypeError,
          "VERYFRONT_DOCS_ORIGIN",
        );
      } finally {
        deleteEnv("VERYFRONT_DOCS_ORIGIN");
      }
      assertEquals(accesses, 0);
    }
  }
});
