import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createBuildBudget } from "./build-budget.ts";

describe("dependency budget of one build", () => {
  it("admits each dependency once and refuses one past the count limit", () => {
    const budget = createBuildBudget({ maxDependencies: 2, maxBytes: 1000 });

    budget.admit("a@1.0.0");
    budget.admit("b@1.0.0");
    budget.admit("a@1.0.0");

    assertThrows(() => budget.admit("c@1.0.0"), Error, "more than 2 dependencies");
  });

  it("refuses further dependencies once the loaded ones pass the byte limit", () => {
    const budget = createBuildBudget({ maxDependencies: 10, maxBytes: 1000 });

    budget.admit("a@1.0.0");
    budget.loaded("a@1.0.0", 600);
    budget.loaded("a@1.0.0", 600);
    budget.admit("b@1.0.0");
    assertThrows(() => budget.loaded("b@1.0.0", 600), Error, "over the 1000-byte limit");
    assertThrows(() => budget.admit("c@1.0.0"), Error, "over the 1000-byte limit");
  });

  it("runs a limited number of loads at once", async () => {
    const budget = createBuildBudget({ maxDependencies: 10, maxBytes: 1000, maxConcurrent: 2 });
    let running = 0;
    let peak = 0;

    const results = await Promise.all([1, 2, 3, 4, 5].map((value) =>
      budget.run(async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 2));
        running -= 1;
        return value;
      })
    ));

    assertEquals(results, [1, 2, 3, 4, 5]);
    assertEquals(peak, 2);
  });
});
