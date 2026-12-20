import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { DEFAULT_CHILD_TASK_DESCRIPTION, resolveChildTaskDescription } from "./task-description.ts";

it("resolveChildTaskDescription keeps an explicit description", () => {
  assertEquals(
    resolveChildTaskDescription({ description: " inspect auth ", prompt: "Inspect." }),
    "inspect auth",
  );
});

it("resolveChildTaskDescription derives a summary from the prompt when description is missing or blank", () => {
  assertEquals(
    resolveChildTaskDescription({ prompt: "  Synthesize the child\nfindings in the root voice." }),
    "Synthesize the child findings in",
  );
  assertEquals(
    resolveChildTaskDescription({ description: " \t", prompt: "Review auth" }),
    "Review auth",
  );
});

it("resolveChildTaskDescription bounds a derived summary and falls back for a blank prompt", () => {
  const derived = resolveChildTaskDescription({ prompt: "x".repeat(200) });
  assertEquals(derived.length, 80);
  assertEquals(derived.endsWith("…"), true);
  assertEquals(resolveChildTaskDescription({ prompt: " \n " }), DEFAULT_CHILD_TASK_DESCRIPTION);
});
