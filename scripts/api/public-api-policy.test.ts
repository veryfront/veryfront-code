import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import type { PublicBreak } from "./compare-public-types.ts";
import {
  contractTestBreaks,
  demotions,
  isStable,
  judge,
  policyProblems,
  type PublicApiPolicy,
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

  it("limits a stable entry point to its listed exports", () => {
    const policy: PublicApiPolicy = {
      entries: {
        "./a": { status: "stable", stableExports: ["x"] },
        "./b": { status: "stable", unstableExports: ["x"] },
        "./c": { status: "beta" },
      },
    };
    assertEquals(
      ["./a", "./b", "./c"].map((entry) => [
        isStable(policy, entry, "x"),
        isStable(policy, entry, "y"),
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
          "./b": { status: "stable", unstableExports: ["x"] },
        },
      }).map(({ entry, name }) => [entry, name]),
      [["./a", undefined], ["./b", "x"]],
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

  it("does not let an approved list of stable exports shrink further", () => {
    const before: PublicApiPolicy = {
      entries: { "./a": { status: "stable" } },
    };
    const digests = [["x", "y"], ["x"]].map((stableExports) =>
      demotions(before, {
        entries: { "./a": { status: "stable", stableExports } },
      }).find(({ name }) => name === undefined)?.digest
    );
    assertEquals(digests.filter(Boolean).length, 2);
    assertEquals(digests[0] === digests[1], false);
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
