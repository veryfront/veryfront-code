import "#veryfront/schemas/_test-setup.ts";
import { assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { requireProjectProcess } from "./project-process-requirement.ts";

const UNSAFE = {
  sharedRuntime: true,
  hostExecutionAllowed: false,
  isolationInForce: true,
  projectProcess: false,
};

describe("project process requirement", () => {
  it("stops a shared runtime that would run isolated project code in its own process", () => {
    assertThrows(() => requireProjectProcess(UNSAFE), Error, "needs WORKER_ISOLATION_PROCESS=1");
  });

  for (
    const change of [
      { projectProcess: true },
      { isolationInForce: false },
      { hostExecutionAllowed: true },
      { sharedRuntime: false },
    ]
  ) {
    it(`accepts ${JSON.stringify(change)}`, () => {
      requireProjectProcess({ ...UNSAFE, ...change });
    });
  }
});
