import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DEFAULT_AGENT_MODEL } from "#veryfront/agent/runtime/model-resolution.ts";
import {
  DEFAULT_AGENT_MODEL_NAME,
  defaultModelKeyMismatchLine,
  inferenceSetupOptionLines,
  NO_INFERENCE_HEADING,
  PROVIDER_KEY_ENV_NAMES,
} from "./inference-setup.ts";

describe("shared/inference-setup", () => {
  const text = inferenceSetupOptionLines().join("\n");

  it("names the Cloud AI Gateway path and discloses the source sync", () => {
    assertStringIncludes(text, "Veryfront Cloud AI Gateway");
    assertStringIncludes(text, "veryfront login");
    assertStringIncludes(text, 'select Veryfront Cloud at "How should your agent get a model?"');
    // Linked dev uploads the source to the Cloud preview at startup
    // (createConnectedDevSourceSync), so the copy must say so.
    assertStringIncludes(text, "syncs your source to its Cloud preview");
    assertEquals(text.includes("publishes nothing"), false);
  });

  it("explains explicit account funding selection and unavailable-key behavior", () => {
    assertStringIncludes(text, "Account settings > AI provider keys");
    assertStringIncludes(text, "account's selected OpenAI or Anthropic key");
    assertStringIncludes(text, "does not fall back to credits");
    assertStringIncludes(text, "to use it for that provider's models");
    assertStringIncludes(text, "OpenAI or Anthropic");
  });

  it("names every provider key the runtime reads", () => {
    assertEquals([...PROVIDER_KEY_ENV_NAMES], [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GOOGLE_API_KEY",
      "MISTRAL_API_KEY",
    ]);
    for (const name of PROVIDER_KEY_ENV_NAMES) assertStringIncludes(text, name);
    assertStringIncludes(text, ".env");
  });

  it("says a non-OpenAI key also needs a matching agent model", () => {
    // The default agent model is openai/gpt-5.4-mini, so an Anthropic, Google, or
    // Mistral key alone fails with default-model-credential-mismatch.
    assertStringIncludes(text, "set OPENAI_API_KEY in .env, which works with the default model");
    assertStringIncludes(text, 'set your agent\'s model to "auto" or "<provider>/<model>"');
  });

  it("points at the dev prompt, not push, as the way to gateway inference", () => {
    assertEquals(text.includes("veryfront push"), false);
  });

  it("states what is missing without claiming no model can run", () => {
    // A project can run `local/...` models or a provider it registers in code,
    // which the CLI cannot see, so the heading names what was checked.
    assertEquals(
      NO_INFERENCE_HEADING,
      "No provider key or linked Cloud project found. To use hosted models, choose one:",
    );
  });

  it("names the model the runtime gives an agent with no model", () => {
    assertEquals(DEFAULT_AGENT_MODEL_NAME, DEFAULT_AGENT_MODEL);
  });

  it("lists every key the default model cannot use in one sentence", () => {
    const prefix =
      'Agents that set no model use "openai/gpt-5.4-mini", which needs OPENAI_API_KEY.';
    assertEquals(
      defaultModelKeyMismatchLine(["ANTHROPIC_API_KEY", "MISTRAL_API_KEY"], {
        autoRunsDirect: true,
      }),
      `${prefix} To use ANTHROPIC_API_KEY or MISTRAL_API_KEY, set the agent's model to "auto" or "<provider>/<model>".`,
    );
    assertEquals(
      defaultModelKeyMismatchLine(
        ["ANTHROPIC_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "MISTRAL_API_KEY"],
        { autoRunsDirect: false },
      ),
      `${prefix} To use ANTHROPIC_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY or MISTRAL_API_KEY, set the agent's model to "<provider>/<model>".`,
    );
  });

  it("follows the public copy rules", () => {
    assert(!/[–—]/.test(text), "copy must not use en or em dashes");
    assert(
      !/[–—]/.test(defaultModelKeyMismatchLine(["ANTHROPIC_API_KEY"], { autoRunsDirect: true })),
      "copy must not use en or em dashes",
    );
  });
});
