import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { CREDIT_LIMIT_KINDS, isCreditLimitKind } from "./credit-limit.ts";

describe("credit limit kinds", () => {
  // The set is a wire contract: the AG-UI RunError schemas on both the emitter
  // (`internal-agents/ag-ui-sse.ts`) and the decoder (`chat/ag-ui.ts`) declare
  // `limit.kind` as exactly these values, so adding one is a wire change.
  it("registers the three gateway credit limits", () => {
    assertEquals([...CREDIT_LIMIT_KINDS], [
      "account_balance",
      "agent_run",
      "provider_spend",
    ]);
  });

  it("accepts every registered kind", () => {
    for (const kind of CREDIT_LIMIT_KINDS) assertEquals(isCreditLimitKind(kind), true);
  });

  // A gateway body is provider-controlled, so the guard is what keeps an
  // unregistered or non-string kind off a public RunError.
  it("rejects an unregistered or non-string kind", () => {
    for (
      const value of [
        "ACCOUNT_BALANCE",
        "account balance",
        "",
        undefined,
        null,
        0,
        { kind: "agent_run" },
        ["agent_run"],
      ]
    ) {
      assertEquals(isCreditLimitKind(value), false);
    }
  });
});
