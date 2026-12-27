import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createInputRequestApprovalGate } from "#veryfront/tool/approval-input-request-gate.ts";

const call = { toolName: "transfer", toolCallId: "call-1", input: { amount: 9 }, policy: {} };

/** A gate on an API that approves the call at once and says another attempt already started it. */
function refusingGate() {
  const starts: string[] = [];
  const gate = createInputRequestApprovalGate({
    apiUrl: "http://api.test",
    authToken: "maker-token",
    runId: "run-1",
    pollIntervalMs: 1,
    fetch: (input) => {
      if (String(input).endsWith("/start")) {
        starts.push(String(input));
        return Promise.resolve(
          Response.json({ code: "approval_already_started" }, { status: 409 }),
        );
      }
      return Promise.resolve(Response.json({
        input_request_id: "ir-1",
        status: "submitted",
        response: { values: { decision: "approve" }, actor: { type: "user", id: "carol" } },
      }));
    },
  });
  return { gate, starts };
}

describe("starting an approved call beside replaced promise methods", () => {
  it("does not run a refused call when code in the runtime replaces promise methods", async () => {
    const { gate, starts } = refusingGate();
    // Let the test runner subscribe to this test before the methods change.
    await Promise.resolve();
    const nativeThen = Promise.prototype.then;
    const nativeConstructor = Promise.prototype.constructor;
    let outcome: unknown;
    try {
      // Makes an ordinary `await` read the refusal as success.
      Object.defineProperty(Promise.prototype, "constructor", {
        value: Object,
        configurable: true,
        writable: true,
      });
      Promise.prototype.then = function (this: Promise<unknown>, resolve, reject) {
        const rejected = (error: unknown) => {
          if (String(error).includes("may already have run")) return resolve?.(undefined);
          return reject?.(error);
        };
        return Reflect.apply(nativeThen, this, [resolve, rejected]);
      } as typeof nativeThen;
      const pending = gate(call);
      await new Promise<void>((done) => {
        const settle = (result: unknown) => {
          outcome = result;
          done();
        };
        Reflect.apply(nativeThen, pending, [settle, settle]);
      });
    } finally {
      Promise.prototype.then = nativeThen;
      Object.defineProperty(Promise.prototype, "constructor", {
        value: nativeConstructor,
        configurable: true,
        writable: true,
      });
    }
    assertEquals(starts.length, 1);
    assertStringIncludes(String(outcome), "may already have run");
  });
});
