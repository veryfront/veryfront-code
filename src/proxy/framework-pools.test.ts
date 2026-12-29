import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { createFrameworkPools, FrameworkPoolUnavailable } from "./framework-pools.ts";

const previous = `sha256:${"a".repeat(64)}`;
const current = `sha256:${"b".repeat(64)}`;
const one = "https://previous.example.test";
const two = "https://current.example.test";
const config = JSON.stringify([[previous, one], [current, two]]);
const unassigned = () => Promise.resolve(null);
const release = {
  environmentId: "env-1",
  releaseId: "release-1",
  frameworkProfileDigest: previous,
};

describe("hosted framework pools", () => {
  it("uses only the active release's pool across simultaneous majors and rollback", async () => {
    const pools = createFrameworkPools(config, "strict", false);
    const upgraded = { ...release, releaseId: "release-2", frameworkProfileDigest: current };
    assertEquals(
      await Promise.all([
        pools.resolve(release, unassigned),
        pools.resolve({ ...upgraded, environmentId: "env-2" }, unassigned),
      ]),
      [one, two],
    );
    assertEquals(await pools.resolve(upgraded, unassigned), two);
    assertEquals(await pools.resolve(release, unassigned), one);
    assertEquals(
      await pools.resolve({}, () => {
        throw Error("unexpected lookup");
      }),
      undefined,
    );
  });

  it("never substitutes a generic or dedicated origin for a versioned release", async () => {
    const pools = createFrameworkPools(config, "strict", false);
    for (
      const ctx of [
        { ...release, environmentId: undefined },
        { ...release, releaseId: undefined },
        { ...release, frameworkProfileDigest: `sha256:${"c".repeat(64)}` },
      ]
    ) {
      await assertRejects(() => pools.resolve(ctx, unassigned), FrameworkPoolUnavailable);
    }
    await assertRejects(() =>
      pools.resolve(release, (id) => {
        assertEquals(id, release.environmentId);
        return Promise.resolve(one);
      }), FrameworkPoolUnavailable);
    await assertRejects(
      () => pools.resolve(release, () => Promise.reject(new Error("offline"))),
      FrameworkPoolUnavailable,
    );
    for (const mode of ["off", "assigned", "strict"] as const) {
      const empty = createFrameworkPools(undefined, mode, false);
      assertEquals(empty.enabled, false);
      await assertRejects(() => empty.resolve(release, unassigned), FrameworkPoolUnavailable);
    }
  });

  it("rejects ambiguous pools, non-origins and incompatible routing modes at startup", () => {
    for (
      const value of [
        "invalid",
        "{}",
        "[]",
        "x".repeat(65537),
        JSON.stringify([["1", one]]),
        JSON.stringify([[previous, one], [previous, two]]),
        JSON.stringify([[previous, one], [current, one + "/"]]),
        ...["file:///tmp", "https://user@example.test", one + "/path", one + "?q"].map(
          (origin) => JSON.stringify([[previous, origin]]),
        ),
      ]
    ) {
      assertThrows(() => createFrameworkPools(value, "strict", false), TypeError);
    }
    assertThrows(() => createFrameworkPools(config, "assigned", false), TypeError);
    assertThrows(() => createFrameworkPools(config, "off", false), TypeError);
    assertThrows(() => createFrameworkPools(config, "strict", true), TypeError);
  });
});
