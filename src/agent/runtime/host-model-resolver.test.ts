import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, beforeEach, describe, it } from "#veryfront/testing/bdd.ts";
import { registerModelProvider } from "#veryfront/provider/model-registry.ts";
import {
  __resetHostModelProviderForTests,
  enableHostModelProvider,
  type HostManagedModel,
  resolveHostManagedModel,
} from "./host-model-resolver.ts";

/** Enable a provider that records what it is asked and answers `managed`. */
function enableRecordingProvider(
  managed: HostManagedModel | undefined,
): Array<{ model?: string }> {
  const asked: Array<{ model?: string }> = [];
  enableHostModelProvider((input) => {
    asked.push(input);
    return Promise.resolve(managed);
  });
  return asked;
}

describe("resolveHostManagedModel", () => {
  const managed: HostManagedModel = {
    modelId: "veryfront-cloud/openai/synthetic-model",
    resolver: () => undefined,
  };

  beforeEach(() => {
    __resetHostModelProviderForTests();
  });

  afterEach(() => {
    __resetHostModelProviderForTests();
  });

  it("resolves to undefined when no provider is enabled", async () => {
    assertEquals(
      await resolveHostManagedModel({ model: "openai/synthetic-model" }, undefined),
      undefined,
      "models resolve in the current realm outside a project worker",
    );
  });

  it("does not ask the provider for an agent with its own transport hook", async () => {
    const asked = enableRecordingProvider(managed);

    const result = await resolveHostManagedModel({
      model: "openai/synthetic-model",
      resolveModelTransport: () => {
        throw new Error("not used");
      },
    }, undefined);

    assertEquals(result, undefined, "the agent's own hook decides its transport");
    assertEquals(asked, [], "the provider must not be asked");
  });

  it("does not ask the provider for a local model", async () => {
    const asked = enableRecordingProvider(managed);

    assertEquals(
      await resolveHostManagedModel({ model: "local/synthetic-model" }, undefined),
      undefined,
      "a configured local model resolves in this realm",
    );
    assertEquals(
      await resolveHostManagedModel({ model: "openai/synthetic-model" }, "local/other"),
      undefined,
      "a local override resolves in this realm",
    );
    assertEquals(asked, [], "the provider must not be asked");
  });

  // The provider-key case mutates the process environment, so it lives in
  // tests/integration/agent/host-model-resolver-direct-key.test.ts.
  it("does not ask the provider for a model the application serves with its own runtime", async () => {
    const asked = enableRecordingProvider(managed);
    const unregister = registerModelProvider("openai", () => {
      throw new Error("not used");
    });
    try {
      assertEquals(
        await resolveHostManagedModel({ model: "openai/synthetic-model" }, undefined),
        undefined,
        "the application's own runtime serves the model in this realm",
      );
    } finally {
      unregister();
    }
    assertEquals(asked, [], "the provider must not be asked");
  });

  it("asks the provider with the configured model and returns its answer", async () => {
    const asked = enableRecordingProvider(managed);

    const result = await resolveHostManagedModel({ model: "openai/synthetic-model" }, undefined);

    assertEquals(result, managed, "the provider's answer is returned as is");
    assertEquals(asked, [{ model: "openai/synthetic-model" }], "the configured model is named");
  });

  it("asks the provider without a model when none is configured", async () => {
    const asked = enableRecordingProvider(managed);

    await resolveHostManagedModel({}, undefined);

    assertEquals(asked, [{}], "an omitted model stays omitted so the host picks its default");
  });

  it("prefers the model override over the configured model", async () => {
    const asked = enableRecordingProvider(managed);

    await resolveHostManagedModel({ model: "openai/synthetic-model" }, "anthropic/other-model");

    assertEquals(asked, [{ model: "anthropic/other-model" }], "the override names the model");
  });

  it("returns undefined when the host does not serve the model", async () => {
    const asked = enableRecordingProvider(undefined);

    assertEquals(
      await resolveHostManagedModel({ model: "openai/synthetic-model" }, undefined),
      undefined,
      "an unmanaged answer leaves resolution to this realm",
    );
    assertEquals(asked.length, 1, "the provider was asked once");
  });
});
