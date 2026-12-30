import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolveGoogleThinkingConfig } from "./google-reasoning.ts";

describe("Google thinking controls", () => {
  it("maps explicit off only for audited model IDs", () => {
    assertEquals(resolveGoogleThinkingConfig({ enabled: false }, "google/gemini-2.5-flash"), {
      thinkingBudget: 0,
    });
    assertEquals(resolveGoogleThinkingConfig({ enabled: false }, "gemini-3.5-flash"), {
      thinkingLevel: "MINIMAL",
    });
    for (
      const id of [undefined, "gemini-2.5-pro", "gemini-2.5-flash-001", "gemini-3-flash-preview"]
    ) {
      assertEquals(resolveGoogleThinkingConfig({ enabled: false }, id), undefined);
      assertEquals(resolveGoogleThinkingConfig(undefined, id), undefined);
    }
  });

  it("retains enabled effort and explicit budget mappings", () => {
    for (
      const [effort, thinkingBudget] of [["low", 512], ["medium", 2048], ["high", 8192], [
        "max",
        -1,
      ]] as const
    ) {
      assertEquals(resolveGoogleThinkingConfig({ enabled: true, effort }, "gemini-2.5-flash"), {
        includeThoughts: true,
        thinkingBudget,
      });
    }
    assertEquals(
      resolveGoogleThinkingConfig(
        { enabled: true, effort: "high", budgetTokens: 1024 },
        "gemini-3.5-flash",
      ),
      { includeThoughts: true, thinkingBudget: 1024 },
    );
    assertThrows(
      () => resolveGoogleThinkingConfig({ enabled: true, budgetTokens: -1 }, "gemini-2.5-flash"),
      TypeError,
    );
  });
});
