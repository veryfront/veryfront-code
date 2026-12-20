import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { DEFAULT_CHILD_TASK_DESCRIPTION, resolveChildTaskDescription } from "./task-description.ts";

describe("resolveChildTaskDescription", () => {
  it("keeps an explicit description", () => {
    assertEquals(resolveChildTaskDescription({ description: " inspect auth " }), "inspect auth");
  });

  it("falls back to a fixed label when description is missing or blank", () => {
    assertEquals(resolveChildTaskDescription({}), DEFAULT_CHILD_TASK_DESCRIPTION);
    assertEquals(
      resolveChildTaskDescription({ description: " \t\n" }),
      DEFAULT_CHILD_TASK_DESCRIPTION,
    );
  });
});
