/**
 * Host-managed model resolution against the process environment: a provider
 * key in the environment keeps the model in the current realm.
 */
import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import {
  __resetHostModelProviderForTests,
  enableHostModelProvider,
  resolveHostManagedModel,
} from "#veryfront/agent/runtime/host-model-resolver.ts";

describe("resolveHostManagedModel with a provider key in the environment", () => {
  afterEach(() => {
    deleteEnv("OPENAI_API_KEY");
    __resetHostModelProviderForTests();
  });

  it("does not ask the host for a model whose provider key is set", async () => {
    const asked: Array<{ model?: string }> = [];
    enableHostModelProvider((input) => {
      asked.push(input);
      return Promise.resolve({
        modelId: "veryfront-cloud/openai/synthetic",
        resolver: () => undefined,
      });
    });

    await resolveHostManagedModel({ model: "openai/synthetic-model" }, undefined);
    assertEquals(asked.length, 1, "without a key the host is asked");

    setEnv("OPENAI_API_KEY", "synthetic-direct-key");
    assertEquals(
      await resolveHostManagedModel({ model: "openai/synthetic-model" }, undefined),
      undefined,
      "the project's own key serves the model in this realm",
    );
    assertEquals(
      await resolveHostManagedModel({ model: "anthropic/other-model" }, "openai/synthetic-model"),
      undefined,
      "the override's provider key decides",
    );
    assertEquals(asked.length, 1, "with a key the host must not be asked");

    await resolveHostManagedModel({ model: "anthropic/other-model" }, undefined);
    assertEquals(asked.length, 2, "a provider without a key still goes to the host");
  });
});
