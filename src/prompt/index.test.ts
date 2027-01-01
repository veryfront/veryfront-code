import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStrictEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import * as factoryModule from "./factory.ts";
import * as promptModule from "./index.ts";
import * as publicPromptModule from "veryfront/prompt";
import * as registryModule from "./registry.ts";

const expectedRuntimeExports = ["getAllPrompts", "getPrompt", "prompt", "registerPrompt"];

describe("prompt/index.ts exports", () => {
  it("preserves the runtime export surface for veryfront/prompt", () => {
    assertEquals(Object.keys(promptModule).sort(), expectedRuntimeExports);
    assertEquals(Object.keys(publicPromptModule).sort(), expectedRuntimeExports);
  });

  it("keeps public exports wired to their owning modules", () => {
    assertStrictEquals(promptModule.prompt, factoryModule.prompt);
    assertStrictEquals(publicPromptModule.prompt, promptModule.prompt);
    for (const name of ["getPrompt", "getAllPrompts", "registerPrompt"] as const) {
      assertStrictEquals(promptModule[name], registryModule[name]);
      assertStrictEquals(publicPromptModule[name], promptModule[name]);
    }
  });
});
