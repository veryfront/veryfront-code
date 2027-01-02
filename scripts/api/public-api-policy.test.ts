import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { comparePublicTypes, packageTree } from "./compare-public-types.ts";
import {
  breakKey,
  contractTestBreaks,
  demotions,
  isGuardedExport,
  isReleasedStable,
  isStable,
  judge,
  policyProblems,
  type PublicApiPolicy,
  type PublicBreak,
  type ReleasedPublicApiPolicy,
  unreleasedApprovals,
} from "./public-api-policy.ts";

const removed: PublicBreak = {
  entry: "./tool",
  name: "tool",
  kind: "export-removed",
  detail: "",
  digest: "removed",
};
const key = "./tool#tool export-removed";
const approval = {
  reason: "Renamed",
  migration: "Use x",
  breaks: [key],
  digests: { [key]: "removed" },
};

describe("public API policy", () => {
  it("reports missing, stale and unknown statuses", () => {
    const policy = {
      entries: { "./old": { status: "stable" }, "./b": { status: "maybe" } },
    } as unknown as PublicApiPolicy;
    assertEquals(policyProblems(policy, ["./a", "./b"]).length, 3);
  });

  it("rejects partial export lists in the current policy", () => {
    for (const field of ["stableExports", "unstableExports"]) {
      for (const status of ["stable", "beta", "internal", "remove"] as const) {
        const policy = { entries: { "./a": { status, [field]: [] } } };
        assertEquals(policyProblems(policy, ["./a"]), [
          `./a uses ${field}, which is not supported. Every export of a stable entry point is promised.`,
        ]);
      }
    }
  });

  it("preserves the partial promises of historical releases", () => {
    const policy: ReleasedPublicApiPolicy = {
      entries: {
        "./a": { status: "stable", stableExports: ["x"] },
        "./b": { status: "stable", unstableExports: ["x"] },
        "./c": { status: "beta" },
      },
    };
    assertEquals(
      ["./a", "./b", "./c"].map((entry) => [
        isReleasedStable(policy, entry, "x"),
        isReleasedStable(policy, entry, "y"),
      ]),
      [[true, false], [false, true], [false, false]],
    );
  });

  it("refuses to drop stability without an approval", () => {
    const before: PublicApiPolicy = {
      entries: { "./a": { status: "stable" }, "./b": { status: "stable" } },
    };
    assertEquals(
      demotions(before, {
        entries: {
          "./a": { status: "beta" },
          "./b": { status: "internal" },
        },
      }).map(({ entry, name }) => [entry, name]),
      [["./a", undefined], ["./b", undefined]],
    );
    assertEquals(demotions(undefined, before), []);
  });

  it("passes only approved breaks before 1.0", () => {
    const versions = { previous: "0.1.1", next: "0.1.2-rc.5" };
    assertEquals(judge([removed], [], versions).unapproved, [removed]);
    const verdict = judge([removed], [approval], versions);
    assertEquals([verdict.approved, verdict.unapproved], [[removed], []]);
  });

  it("holds an approved break for the next major version after 1.0", () => {
    assertEquals(
      judge([removed], [approval], { previous: "1.2.0", next: "1.3.0" })
        .needsMajor,
      [removed],
    );
    assertEquals(
      judge([removed], [approval], { previous: "1.2.0", next: "2.0.0-rc.1" })
        .approved,
      [removed],
    );
    assertEquals(
      judge([removed], [{ ...approval, compatible: true }], {
        previous: "1.2.0",
        next: "1.3.0",
      }).approved,
      [removed],
    );
  });

  it("does not reuse an approval that a release already contains", () => {
    const versions = { previous: "0.1.1", next: "0.1.2" };
    assertEquals(unreleasedApprovals([approval], []), [approval]);
    const left = unreleasedApprovals([approval], [approval]);
    assertEquals(left, []);
    assertEquals(judge([removed], left, versions).unapproved, [removed]);
    const again = { ...approval, reason: "A second change." };
    assertEquals(unreleasedApprovals([again], [approval]), [again]);
  });

  it("does not let an approval cover a later change", () => {
    const versions = { previous: "1.0.0", next: "1.0.1" };
    const change: PublicBreak = { ...removed, kind: "changed", digest: "one" };
    const name = "./tool#tool changed";
    const first = {
      ...approval,
      compatible: true,
      breaks: [name],
      digests: { [name]: "one" },
    };
    assertEquals(judge([change], [first], versions).approved, [change]);
    const later = { ...change, digest: "two" };
    const verdict = judge([later], [first], versions);
    assertEquals([verdict.unapproved, verdict.unusedApprovals], [[later], []]);
    // One compatible approval does not hide that another one is not.
    const second = { ...first, compatible: false, digests: { [name]: "two" } };
    assertEquals(judge([later], [first, second], versions).needsMajor, [later]);
    assertEquals(
      judge([{ ...change }], [first, second], versions).needsMajor,
      [change],
    );
  });

  it("refuses a break or an approval without a digest", () => {
    const versions = { previous: "0.1.1", next: "0.1.2" };
    const { digests: _, ...undated } = approval;
    const approvals = [undated as typeof approval];
    assertEquals(judge([removed], approvals, versions).unapproved, [removed]);
    const { digest: __, ...rest } = removed;
    const unknown = rest as PublicBreak;
    assertEquals(judge([unknown], approvals, versions).unapproved, [unknown]);
  });

  it("asks again when an approved contract test changes further", () => {
    const versions = { previous: "0.1.1", next: "0.1.2" };
    const breaks = (text?: string) =>
      contractTestBreaks("3\t0\tnew.test.ts\n1\t2\ta.test.ts\n", () => text);
    const [first] = breaks("assert(1)");
    const name = "a.test.ts contract-test-changed";
    const approved = {
      ...approval,
      breaks: [name],
      digests: { [name]: first!.digest },
    };
    const open = (text?: string) =>
      judge(breaks(text), [approved], versions).unapproved.length;
    assertEquals(["assert(1)", "assert(2)", undefined].map(open), [0, 1, 1]);
  });

  it("promises every current stable export without demoting historical promises", () => {
    const next: PublicApiPolicy = { entries: { "./a": { status: "stable" } } };
    const before: ReleasedPublicApiPolicy = {
      entries: { "./a": { status: "stable", stableExports: ["kept"] } },
    };
    assertEquals(isStable(next, "./a"), true);
    assertEquals(isStable(next, "./missing"), false);
    assertEquals(isReleasedStable(before, "./a", "oldUnpromised"), false);
    assertEquals(isReleasedStable(before, "./a", "kept"), true);
    assertEquals(demotions(before, next), []);
  });

  it("guards newly promised names and matches removal approvals before release", () => {
    const current: PublicApiPolicy = {
      entries: { "./tool": { status: "stable" } },
    };
    const tree = (source: string) =>
      packageTree(
        new Map([
          [
            "/package.json",
            JSON.stringify({
              version: "0.1.0",
              exports: { "./tool": { types: "./entry.d.ts" } },
            }),
          ],
          ["/entry.d.ts", source],
        ]),
      );
    for (
      const partial of [{ stableExports: ["kept"] }, {
        unstableExports: ["tool"],
      }]
    ) {
      const released: ReleasedPublicApiPolicy = {
        entries: { "./tool": { status: "stable", ...partial } },
      };
      const compare = (source: string) =>
        comparePublicTypes(
          tree("export declare const kept: 1; export declare const tool: 1;"),
          tree(source),
          ["./tool"],
          (entry, name) => isGuardedExport(current, released, entry, name),
        ).breaks;
      const removals = compare("export declare const kept: 1;");
      const versions = { previous: "0.1.0", next: "0.1.1" };
      assertEquals(judge(removals, [], versions).unapproved.map(breakKey), [
        key,
      ]);
      const verdict = judge(removals, [approval], versions);
      assertEquals(verdict.approved.map(breakKey), [key]);
      assertEquals(verdict.unusedApprovals, []);
      assertEquals(
        compare("export declare const kept: 1; export declare const tool: 2;")
          .map(breakKey),
        ["./tool#tool changed"],
      );
      assertEquals(compare("export declare const tool: 1;").map(breakKey), [
        "./tool#kept export-removed",
      ]);
      const demoted: PublicApiPolicy = {
        entries: { "./tool": { status: "beta" } },
      };
      assertEquals(isGuardedExport(demoted, released, "./tool", "kept"), true);
      assertEquals(isGuardedExport(demoted, released, "./tool", "tool"), false);
    }
    assertEquals(isGuardedExport(current, current, "./tool", "tool"), true);
    assertEquals(isGuardedExport(current, undefined, "./tool", "tool"), true);
  });

  it("needs a reason, and names approvals that match nothing", () => {
    const versions = { previous: "0.1.1", next: "0.1.2" };
    assertThrows(
      () => judge([], [{ ...approval, reason: " " }], versions),
      Error,
      "needs a reason",
    );
    assertEquals(judge([], [approval], versions).unusedApprovals, [key]);
  });
});
