import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

import { problemSummary, statusWriteFailure } from "./delegated-user-http.ts";

describe("agent/hosted/delegated-user-http problemSummary", () => {
  it("names the API's detail and its code, reason or slug", () => {
    assertEquals(
      problemSummary({ detail: "The role cannot change.", code: "approval_refused", slug: "x" }),
      ' Veryfront said: "The role cannot change." (approval_refused).',
    );
    assertEquals(
      problemSummary({ title: "State Conflict", reason: "lead_reassignment_required" }),
      ' Veryfront said: "State Conflict" (lead_reassignment_required).',
    );
    assertEquals(
      problemSummary({ slug: "state-conflict" }),
      " Veryfront named the reason: state-conflict.",
    );
  });

  it("says nothing for a body that names no reason", () => {
    for (const body of [undefined, null, "text", [], {}, { detail: "  " }, { detail: 42 }]) {
      assertEquals(problemSummary(body), "");
    }
    assertEquals(problemSummary(Object.create({ detail: "inherited" })), "");
  });

  it("keeps a code only when it is a short machine word", () => {
    assertEquals(
      problemSummary({ detail: "No.", code: "has spaces in it", slug: "state-conflict" }),
      ' Veryfront said: "No." (state-conflict).',
    );
    assertEquals(
      problemSummary({ detail: "No.", code: "x".repeat(65) }),
      ' Veryfront said: "No."',
    );
  });

  it("keeps one line, caps its length and redacts credential-shaped runs", () => {
    const summary = problemSummary({
      detail:
        "Line one\nline two\u0000 Authorization: Bearer abc.def.ghi token vf_live_9f8e7d6c5b4a " +
        "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl run 4f3c2b1a0e9d8c7b6a5f4e3d2c1b0a9f8e7d " +
        "for project 10000000-1000-4000-8000-100000000005 and sensitive_capabilities_disabled_for_this_account",
    });
    assertEquals(summary.includes("\n"), false);
    assertEquals(summary.includes("\u0000"), false);
    for (
      const secret of [
        "abc.def.ghi",
        "vf_live_9f8e7d6c5b4a",
        "eyJhbGciOiJIUzI1NiJ9",
        "4f3c2b1a0e9d8c7b",
      ]
    ) {
      assertEquals(summary.includes(secret), false, secret);
    }
    assertEquals(summary.includes("Line one line two"), true, summary);
    assertEquals(summary.includes("10000000-1000-4000-8000-100000000005"), true, summary);
    assertEquals(
      summary.includes("sensitive_capabilities_disabled_for_this_account"),
      true,
      summary,
    );

    const long = problemSummary({ detail: "word ".repeat(200) });
    assertEquals(long.length < 340, true, String(long.length));
    assertEquals(long.includes("…"), true);
  });
});

describe("agent/hosted/delegated-user-http statusWriteFailure", () => {
  it("carries the reason for a 4xx, and never for a 5xx", () => {
    const refusal = { detail: "The member already has this role.", slug: "state-conflict" };
    assertEquals(
      statusWriteFailure(409, refusal).message,
      'The Veryfront API rejected this change (409). Veryfront said: "The member already has this role." (state-conflict). Nothing changed.',
    );
    assertEquals(
      statusWriteFailure(409).message,
      "The Veryfront API rejected this change (409). Check the input. Nothing changed.",
    );
    assertEquals(statusWriteFailure(502, refusal).message.includes("already has this role"), false);
    assertEquals(statusWriteFailure(401, refusal).message.includes("already has this role"), false);
  });
});
