import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { normalizeAgentDelegateIds } from "./agent-delegation-names.ts";

describe("agent delegate ids", () => {
  it("distinguishes omitted delegates from an empty explicit list", () => {
    assertEquals(normalizeAgentDelegateIds("main", undefined), undefined);
    assertEquals(normalizeAgentDelegateIds("main", [" ", ""]), []);
  });
  it("trims and deduplicates in declaration order without filling sparse slots", () => {
    const ids = [" review ", "search", "review", "Review"];
    ids[5] = "search ";
    assertEquals(normalizeAgentDelegateIds("main", ids), ["review", "search", "Review"]);
    assertThrows(
      () => normalizeAgentDelegateIds("main", [" main "]),
      Error,
      "cannot delegate to itself",
    );
  });
  it("counts the provider tool prefix towards the 64-character limit", () => {
    const id = "a".repeat(58);
    assertEquals(normalizeAgentDelegateIds("main", [id]), [id]);
    for (const invalid of [id + "a", "agent/name"]) {
      assertThrows(() => normalizeAgentDelegateIds("main", [invalid]), Error, "invalid tool name");
    }
  });
});
