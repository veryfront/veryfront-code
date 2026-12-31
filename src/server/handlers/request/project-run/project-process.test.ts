import {
  assertEquals,
  assertExists,
  assertStringIncludes,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createCtx } from "../internal-agent-run.test-helpers.ts";
import { assertProjectRunHasProcess } from "./project-process.ts";
import { readProjectExecutionUnavailable } from "../api/project-agents.ts";

describe("project run admission", () => {
  it("refuses both run surfaces on shared hosts without resolved configuration", () => {
    const ctx = {
      ...createCtx(),
      prepareHostedConfigContext: () => {
        throw new Error("unexpected config read");
      },
    };
    for (
      const [surface, kind] of [["project-run", "tasks and evals"], [
        "workflow-run",
        "workflows",
      ]] as const
    ) {
      const error = assertThrows(() => assertProjectRunHasProcess(ctx, surface));
      const detail = readProjectExecutionUnavailable(error);
      assertExists(detail);
      assertStringIncludes(detail, kind);
    }
  });

  it("allows explicit local execution even when hosted preparation is available", () => {
    const ctx = {
      ...createCtx(),
      isLocalProject: true,
      prepareHostedConfigContext: () => {
        throw new Error("unexpected config read");
      },
    };
    assertEquals(assertProjectRunHasProcess(ctx), undefined);
  });
});
