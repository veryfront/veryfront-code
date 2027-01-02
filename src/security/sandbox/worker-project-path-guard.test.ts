import { assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { resolve } from "node:path";
import { makeProjectPathGuard } from "./worker-project-path-guard.ts";

describe("worker project path guard lexical containment", () => {
  it("rejects traversal before consulting the filesystem", async () => {
    const guard = makeProjectPathGuard(resolve("project-path-guard-fixture"));
    await assertRejects(() => guard("../outside.txt"), Error, "Path escapes project directory");
  });

  it("rejects an absolute path outside the project", async () => {
    const guard = makeProjectPathGuard(resolve("project-path-guard-fixture"));
    await assertRejects(
      () => guard(resolve("project-path-guard-fixture-other/file.txt")),
      Error,
      "Path escapes project directory",
    );
  });

  it("rejects traversal after normalizing nested segments", async () => {
    const guard = makeProjectPathGuard(resolve("project-path-guard-fixture"));
    await assertRejects(
      () => guard("nested/../../outside.txt"),
      Error,
      "Path escapes project directory",
    );
  });
});
