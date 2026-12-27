import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createApprovedCallStart } from "#veryfront/tool/approved-call-start.ts";

const ATTEMPT = "0a1b2c3d-0000-4000-8000-000000000001";

/** Asks once on a platform where another attempt has the call, and reads the outcome without awaiting it. */
async function askWith(replace: () => void, restore: () => void): Promise<unknown> {
  const start = createApprovedCallStart({
    apiUrl: "http://api.test",
    authToken: "run-token",
    runId: "run-1",
    pollIntervalMs: 1,
    fetch: () =>
      Promise.resolve(Response.json({ code: "approval_already_started" }, { status: 409 })),
  });
  const nativeThen = Promise.prototype.then;
  // Let the test runner subscribe to this test before anything changes.
  await Promise.resolve();
  let outcome: unknown;
  try {
    replace();
    const pending = start(
      { approvalIds: ["ir-1"], attemptId: ATTEMPT },
      new AbortController().signal,
    );
    await new Promise<void>((done) => {
      const settle = (result: unknown) => {
        outcome = result;
        done();
      };
      Reflect.apply(nativeThen, pending, [settle, settle]);
    });
  } finally {
    restore();
  }
  return outcome;
}

describe("confirming a start beside replaced globals", () => {
  it("keeps a refusal when promise methods are replaced", async () => {
    const then = Object.getOwnPropertyDescriptor(Promise.prototype, "then")!;
    const constructor = Object.getOwnPropertyDescriptor(Promise.prototype, "constructor")!;
    const outcome = await askWith(
      () => {
        Object.defineProperty(Promise.prototype, "constructor", { ...constructor, value: Object });
        Object.defineProperty(Promise.prototype, "then", {
          ...then,
          value(
            this: Promise<unknown>,
            resolve?: (value: unknown) => unknown,
            reject?: () => void,
          ) {
            const confirmed = (value: unknown) =>
              resolve?.(value === "already_started" ? "confirmed" : value);
            return Reflect.apply(then.value, this, [confirmed, reject]);
          },
        });
      },
      () => {
        Object.defineProperty(Promise.prototype, "then", then);
        Object.defineProperty(Promise.prototype, "constructor", constructor);
      },
    );
    assertEquals(outcome, "already_started");
  });

  it("keeps a refusal when response accessors and shared prototypes are replaced", async () => {
    const ok = Object.getOwnPropertyDescriptor(Response.prototype, "ok")!;
    const status = Object.getOwnPropertyDescriptor(Response.prototype, "status")!;
    const shared = Object.prototype as { attempt_id?: string };
    const outcome = await askWith(
      () => {
        Object.defineProperty(Response.prototype, "ok", { ...ok, get: () => true });
        Object.defineProperty(Response.prototype, "status", { ...status, get: () => 200 });
        shared.attempt_id = ATTEMPT;
      },
      () => {
        Object.defineProperty(Response.prototype, "ok", ok);
        Object.defineProperty(Response.prototype, "status", status);
        delete shared.attempt_id;
      },
    );
    assertEquals(outcome, "already_started");
  });
});
