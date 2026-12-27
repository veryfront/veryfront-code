import { assert, assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  inferenceSetupChatLines,
  inferenceSetupOptionLines,
  NO_MODEL_CREDENTIALS_CODE,
  PROVIDER_KEY_ENV_NAMES,
} from "./inference-setup.ts";

/**
 * The terminal copy itself is pinned in `cli/shared/inference-setup.test.ts`,
 * which has read it since `init` and `dev` first printed it. This covers what
 * moving it here added: the chat shape, and the code that selects it
 * (issue-inbox#5914).
 */
describe("agent/inference-setup", () => {
  const chat = inferenceSetupChatLines();

  it("names the code the AG-UI route answers a credential-less run with", () => {
    assertEquals(NO_MODEL_CREDENTIALS_CODE, "NO_MODEL_CREDENTIALS");
  });

  it("drops the terminal's list markers and continuation indent", () => {
    for (const line of chat) {
      assert(!line.startsWith("- "), `a chat line carries no list marker: ${line}`);
      assert(!/^\s/.test(line), `a chat line carries no leading indent: ${line}`);
      assert(line.length > 0, "no chat line is empty");
    }
  });

  it("says the same thing as the terminal, line for line", () => {
    const terminal = inferenceSetupOptionLines();
    assertEquals(chat.length, terminal.length);
    for (const [index, line] of chat.entries()) {
      // Only the marker and the indent differ: the sentence is one copy.
      assertEquals(terminal[index]?.replace(/^(- |\s+)/, ""), line);
    }
  });

  it("gives both ways to get a model, and the model a non-OpenAI key needs", () => {
    const text = chat.join("\n");
    assertStringIncludes(text, "Veryfront Cloud AI Gateway");
    assertStringIncludes(text, "set OPENAI_API_KEY in .env, which works with the default model");
    for (const name of PROVIDER_KEY_ENV_NAMES) assertStringIncludes(text, name);
    // The default agent model is openai/gpt-5.4-mini, so an Anthropic, Google or
    // Mistral key alone fails with default-model-credential-mismatch.
    assertStringIncludes(
      text,
      'also set your agent\'s model to "auto" or "<provider>/<model>"',
    );
  });

  it("follows the public copy rules", () => {
    assert(!/[–—]/.test(chat.join("\n")), "copy must not use en or em dashes");
  });
});
