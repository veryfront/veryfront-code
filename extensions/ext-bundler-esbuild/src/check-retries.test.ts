import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { CheckRetries } from "./check-retries.ts";

describe("check retry cooldowns", () => {
  it("expires at the boundary without reads extending the cooldown", () => {
    let now = 0;
    const retries = new CheckRetries(() => now);
    retries.record("first");
    now = CheckRetries.cooldown - 1;
    assertEquals(retries.has("first"), true);
    assertEquals(retries.has("other"), false);
    now += 1;
    assertEquals(retries.has("first"), false);
    retries.record("first");
    assertEquals(retries.has("first"), true);
  });

  it("bounds retained keys and keeps the most recently recorded failure", () => {
    const retries = new CheckRetries(() => 0);
    for (let index = 0; index < CheckRetries.capacity; index++) retries.record(`${index}`);
    retries.record("0");
    retries.record("last");
    assertEquals(retries.has("0"), true);
    assertEquals(retries.has("1"), false);
    assertEquals(retries.has("last"), true);
  });
});
