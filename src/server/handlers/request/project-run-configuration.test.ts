import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseProjectRunConfiguration } from "./project-run-configuration.ts";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const reference = {
  version: 1,
  projectId: id(1),
  environmentId: id(2),
  releaseId: id(3),
  deploymentId: id(4),
  configurationId: `configuration-${"a".repeat(64)}`,
};
const source = {
  projectId: id(1),
  canonicalRunId: id(5),
  executionAttemptId: id(6),
  runtimeTargetKind: "environment",
  runtimeTargetEnvironmentId: id(2),
  runtimeTargetBranchId: null,
};
describe("captured project run configuration envelope", () => {
  it("snapshots the exact immutable reference", () => {
    const input = { ...reference };
    const result = parseProjectRunConfiguration(input, source);
    input.releaseId = id(99);
    assertEquals(result, reference);
    assert(Object.isFrozen(result));
  });
  it("preserves explicit legacy absence", () =>
    assertEquals(parseProjectRunConfiguration(undefined, source), undefined));
  for (
    const invalid of [
      null,
      {},
      { ...reference, version: 2 },
      { ...reference, secret: "not-allowed" },
      { ...reference, configurationId: "invalid" },
      Object.create(reference),
    ]
  ) {
    it("refuses malformed or non-own reference data", () => {
      assertThrows(() => parseProjectRunConfiguration(invalid, source));
    });
  }
  for (
    const selection of [
      { ...source, projectId: id(99) },
      { ...source, runtimeTargetEnvironmentId: id(99) },
      { ...source, runtimeTargetKind: "main_branch" },
      { ...source, runtimeTargetBranchId: id(99) },
      { ...source, canonicalRunId: undefined },
    ]
  ) {
    it("refuses a source mismatch or absent canonical run", () => {
      assertThrows(() => parseProjectRunConfiguration(reference, selection));
    });
  }
});
