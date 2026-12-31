import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { requiresProjectRunSchemaCapture } from "./project-run-schema-capture.ts";

describe("project run schema capture", () => {
  it("exempts only exact fixed task targets, even when a workflow shares the name", () => {
    for (
      const name of [
        "eval",
        "knowledge-ingest",
        "release-asset-build",
        "dependency-artifact-build",
        "style-artifact-build",
      ]
    ) {
      const target = "task:" + name;
      assertEquals(requiresProjectRunSchemaCapture("task", target), false);
      assertEquals(requiresProjectRunSchemaCapture("task", target + "-custom"), true);
      assertEquals(requiresProjectRunSchemaCapture("workflow", target), true);
    }
  });
  it("leaves tool schemas with their tools", () => {
    assertEquals(requiresProjectRunSchemaCapture("tool", "tool:lookup"), false);
  });
});
