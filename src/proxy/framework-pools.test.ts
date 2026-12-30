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

  it("selects only the assigned namespace and exact profile across rollback", async () => {
    const zero = `sha256:${"0".repeat(64)}`;
    const pools = createFrameworkPools(
      JSON.stringify([[zero, one], [current, two]]),
      "strict",
      false,
    );
    const assigned = (shortId: string) => {
      const namespace = `veryfront-server-${shortId}`;
      return { shortId, targetUrl: `http://${namespace}.${namespace}.svc.cluster.local` };
    };
    const server = assigned("2847395106");
    const lookup = () => Promise.resolve(server);
    const original = { ...release, frameworkProfileDigest: zero };
    const upgraded = { ...release, releaseId: "release-2", frameworkProfileDigest: current };
    const expected = `http://fw-${"0".repeat(50)}.veryfront-server-2847395106.svc.cluster.local`;
    assertEquals(await pools.resolve(original, lookup), expected);
    assertEquals(
      await pools.resolve(upgraded, lookup),
      "http://fw-4og1sx0wpug6bz5f2vb8qruk2geg9nwv786ngf3qgy79ljxqkb.veryfront-server-2847395106.svc.cluster.local",
    );
    assertEquals(await pools.resolve(original, lookup), expected);
    for (
      const invalid of [
        { ...server, shortId: "2847395107" },
        { ...server, targetUrl: server.targetUrl + ".example.test" },
        assigned("bad.name"),
        assigned("5000000000"),
      ]
    ) {
      await assertRejects(
        () => pools.resolve(original, () => Promise.resolve(invalid)),
        FrameworkPoolUnavailable,
      );
    }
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
        return Promise.resolve({ shortId: "2847395106", targetUrl: one });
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
