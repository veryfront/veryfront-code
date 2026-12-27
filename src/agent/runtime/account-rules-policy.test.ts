import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  bindAccountApprovalRules,
  parseAccountApprovalRules,
} from "#veryfront/tool/account-approval-rules.ts";
import { role, type ToolApprovalGate } from "#veryfront/tool/approval.ts";
import { accountRulesAllowFallback, uncoveredByWrapperApproval } from "./account-rules-policy.ts";

const approvers = [role("admin")];
const rules = (...data: object[]) => parseAccountApprovalRules({ data });
const named = (tool: string) => ({ match: { tools: [tool] }, requires: { approval: true } });
const destructive = (quorum?: number) => ({
  match: { destructive: true },
  requires: { approval: true, ...(quorum ? { quorum } : {}) },
});

describe("account rules on what a wrapper calls", () => {
  const uncovered = (
    data: object[],
    approved?: { approvers: typeof approvers; quorum?: number },
    annotations?: { readOnlyHint: boolean },
  ) => uncoveredByWrapperApproval(rules(...data), ["create_file"], annotations, approved);

  it("needs an approval that is at least as strict as the operation's own", () => {
    assertEquals(uncovered([destructive()]), true);
    assertEquals(uncovered([destructive()], { approvers }), false);
    assertEquals(uncovered([destructive(2)], { approvers }), true);
    assertEquals(uncovered([destructive(2)], { approvers, quorum: 2 }), false);
    assertEquals(uncovered([destructive(2)], undefined, { readOnlyHint: true }), false);
  });

  it("never covers an operation a rule names", () => {
    for (const name of ["create_file", "veryfront__create_file"]) {
      assertEquals(uncovered([named(name)], { approvers, quorum: 9 }), true);
    }
    assertEquals(uncovered([named("other")]), false);
  });

  it("never covers a destructive operation that a rule for destructive calls names", () => {
    const both = (tool: string) => ({
      match: { tools: [tool], destructive: true },
      requires: { approval: true },
    });
    for (const name of ["create_file", "veryfront__create_file"]) {
      assertEquals(uncovered([destructive(), both(name)], { approvers, quorum: 9 }), true);
      assertEquals(uncovered([both(name)], { approvers }, { readOnlyHint: true }), false);
    }
    assertEquals(uncovered([destructive(), both("other")], { approvers }), false);
  });
});

describe("account rules on a host fallback", () => {
  const allowed = (data: object[]) => {
    const requestToolApproval: ToolApprovalGate = () =>
      Promise.resolve({ approved: true, outcome: "approved" });
    bindAccountApprovalRules(requestToolApproval, () => Promise.resolve(rules(...data)));
    return accountRulesAllowFallback({ requestToolApproval }, "update_file");
  };

  it("allows it only when no rule covers the other tool", async () => {
    assertEquals(await allowed([]), true);
    assertEquals(await allowed([named("create_file")]), true);
    assertEquals(await allowed([named("veryfront__update_file")]), false);
    assertEquals(await allowed([destructive()]), false);
    assertEquals(await accountRulesAllowFallback(undefined, "update_file"), true);
  });

  it("fails when the rules cannot be read", async () => {
    const requestToolApproval: ToolApprovalGate = () =>
      Promise.resolve({ approved: true, outcome: "approved" });
    bindAccountApprovalRules(requestToolApproval, () => Promise.reject(new Error("unreadable")));
    await assertRejects(
      () => accountRulesAllowFallback({ requestToolApproval }, "update_file"),
      Error,
      "unreadable",
    );
  });
});
