import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createBuildBudget } from "./build-budget.ts";

const sized = (key: string, bytes: number) => () => Promise.resolve({ key, bytes });

describe("dependency budget of one build", () => {
  it("admits each dependency once and refuses one past the count limit", async () => {
    const budget = createBuildBudget({ maxDependencies: 2, maxBytes: 1000 });

    await budget.load("a@1.0.0", sized("a", 1));
    await budget.load("b@1.0.0", sized("b", 1));
    await budget.load("a@1.0.0", sized("a", 1));

    await assertRejects(
      () => budget.load("c@1.0.0", sized("c", 1)),
      Error,
      "more than 2 dependencies",
    );
  });

  it("counts a stored module once and refuses further loads past the byte limit", async () => {
    const budget = createBuildBudget({ maxDependencies: 10, maxBytes: 1000 });

    // Two requests that resolve to one stored module.
    await budget.load("a@^1", sized("a", 600));
    await budget.load("a@1.0.0", sized("a", 600));

    await assertRejects(
      () => budget.load("b@1.0.0", sized("b", 600)),
      Error,
      "over the 1000-byte limit",
    );
    await assertRejects(
      () => budget.load("c@1.0.0", sized("c", 1)),
      Error,
      "over the 1000-byte limit",
    );
  });

  it("runs a limited number of loads at once", async () => {
    const budget = createBuildBudget({ maxDependencies: 10, maxBytes: 1000, maxConcurrent: 2 });
    let running = 0;
    let peak = 0;

    const results = await Promise.all(
      ["a", "b", "c", "d", "e"].map((key) =>
        budget.load(key, async () => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, 2));
          running -= 1;
          return { key, bytes: 1 };
        })
      ),
    );

    assertEquals(results.map((result) => result.key), ["a", "b", "c", "d", "e"]);
    assertEquals(peak, 2);
  });

  it("does not start a waiting load once a finished one has used the budget", async () => {
    const budget = createBuildBudget({ maxDependencies: 10, maxBytes: 100, maxConcurrent: 1 });
    const started: string[] = [];
    const load = (id: string) =>
      budget.load(id, () => {
        started.push(id);
        return Promise.resolve({ key: id, bytes: 101 });
      });

    const results = await Promise.allSettled([load("a"), load("b")]);

    assertEquals(results.map((result) => result.status), ["rejected", "rejected"]);
    assertEquals(started, ["a"]);
  });
});
