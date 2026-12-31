import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { callComponentDirectly, isDirectComponentCall } from "./direct-component-call.ts";

it("restores the outer call after an exception and exits before awaiting", async () => {
  const result = callComponentDirectly(async () => {
    assertThrows(
      () =>
        callComponentDirectly(() => {
          throw new Error("render failed");
        }),
      Error,
      "render failed",
    );
    assertEquals(isDirectComponentCall(), true);
    await Promise.resolve();
    return isDirectComponentCall();
  });
  assertEquals(isDirectComponentCall(), false);
  assertEquals(await result, false);
});
