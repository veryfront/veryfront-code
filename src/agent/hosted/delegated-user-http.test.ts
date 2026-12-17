import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

import { problemSummary, refusalSummary, statusWriteFailure } from "./delegated-user-http.ts";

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

  it("keeps one line, caps its length and redacts credential-shaped words", () => {
    // Built from parts, so the source holds no credential-shaped literal.
    const scheme = ["Bea", "rer"].join("");
    const schemeValue = ["abc", "def", "ghi"].join(".");
    const key = ["vf", "live", "9f8e7d6c5b4a"].join("_");
    const jwt = ["ey" + "JhbGciOiJIUzI1NiJ9", "ey" + "JzdWIiOiIxIn0", "c2lnbmF0dXJl"].join(".");
    const run = ["4f3c2b1a0e9d", "8c7b6a5f4e3d", "2c1b0a9f8e7d"].join("");
    const summary = problemSummary({
      detail: `Line one\nline two\u0000 Authorization: ${scheme} ${schemeValue} token ${key} ` +
        `jwt ${jwt} run ${run} for project 10000000-1000-4000-8000-100000000005 and ` +
        "sensitive_capabilities_disabled_for_this_account",
    });
    assertEquals(summary.includes("\n"), false);
    assertEquals(summary.includes("\u0000"), false);
    for (const secret of [schemeValue, key, jwt, run]) {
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

  it("never names a credential-shaped code, reason or slug", () => {
    const key = ["vf", "live", "9f8e7d6c5b4a"].join("_");
    const run = ["4f3c2b1a0e9d", "8c7b6a5f4e3d"].join("");
    assertEquals(problemSummary({ detail: "No.", code: key }), ' Veryfront said: "No."');
    assertEquals(
      problemSummary({ detail: "No.", reason: run, slug: "state-conflict" }),
      ' Veryfront said: "No." (state-conflict).',
    );
    assertEquals(problemSummary({ code: key }), "");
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
  it("names the reason for a refusal, and never for 401, 429 or a status outside 4xx", () => {
    const refusal = { detail: "Not for you.", code: "auth_hint" };
    assertEquals(refusalSummary(403, refusal), ' Veryfront said: "Not for you." (auth_hint).');
    assertEquals(refusalSummary(409, refusal), ' Veryfront said: "Not for you." (auth_hint).');
    for (const status of [200, 302, 401, 429, 500, 503]) {
      assertEquals(refusalSummary(status, refusal), "", String(status));
    }
  });
});
