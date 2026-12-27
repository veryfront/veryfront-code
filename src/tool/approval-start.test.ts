import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createInputRequestApprovalGate } from "./approval-input-request-gate.ts";

const call = { toolName: "transfer", toolCallId: "call-1", input: { amount: 9 }, policy: {} };

/** A gate on an API where the call is approved at once; `answer` replies to each start of it. */
function approvedGate(answer: (attemptId: string) => Response | Promise<Response>) {
  const starts: string[] = [];
  const gate = createInputRequestApprovalGate({
    apiUrl: "http://api.test",
    authToken: "maker-token",
    runId: "run-1",
    pollIntervalMs: 1,
    fetch: (input, init) => {
      if (String(input) === "http://api.test/input-requests/ir-1/start") {
        const { attempt_id } = JSON.parse(String(init?.body));
        starts.push(attempt_id);
        return Promise.resolve(answer(attempt_id));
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

const confirm = (attemptId: string) =>
  Response.json({ input_request_id: "ir-1", attempt_id: attemptId });

describe("starting an approved call", () => {
  it("runs the call once the platform confirms this attempt", async () => {
    const { gate, starts } = approvedGate(confirm);
    assertEquals((await gate(call)).approved, true);
    assertEquals(starts.length, 1);
  });

  it("asks again as the same attempt when an answer is lost or the API is busy", async () => {
    const replies = [
      () => Promise.reject(new TypeError("connection reset")),
      () => new Response("{}", { status: 503 }),
      confirm,
    ];
    const { gate, starts } = approvedGate((id) => replies.shift()!(id));
    assertEquals((await gate(call)).approved, true);
    assertEquals(starts.length, 3);
    assertEquals(new Set(starts).size, 1);
  });

  it("counts a call that asks twice through one gate as one attempt, and another gate as another", async () => {
    const { gate, starts } = approvedGate(confirm);
    await gate(call);
    await gate(call);
    assertEquals(new Set(starts).size, 1);
    const other = approvedGate(confirm);
    await other.gate(call);
    assertEquals(other.starts[0] === starts[0], false);
  });

  it("does not run a call another attempt already started", async () => {
    const { gate, starts } = approvedGate(() =>
      Response.json({ code: "approval_already_started", detail: "started" }, { status: 409 })
    );
    await assertRejects(() => gate(call), Error, "may already have run");
    assertEquals(starts.length, 1);
  });

  it("does not run a call the platform refuses to start or does not confirm", async () => {
    for (
      const answer of [
        () => Response.json({ detail: "The run has ended." }, { status: 409 }),
        () => Response.json({ detail: "Input request not found" }, { status: 404 }),
        () => Response.json({ detail: "Forbidden" }, { status: 403 }),
        () => Response.json({}),
        () => Response.json({ attempt_id: "another-attempt" }),
      ]
    ) {
      const { gate, starts } = approvedGate(answer);
      await assertRejects(() => gate(call));
      assertEquals(starts.length, 1);
    }
  });

  it("does not run a refused call when code in the runtime replaces promise methods", async () => {
    const { gate, starts } = approvedGate(() =>
      Response.json({ code: "approval_already_started" }, { status: 409 })
    );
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
        return Reflect.apply(nativeThen, this, [
          resolve,
          (error: unknown) =>
            String(error).includes("may already have run") ? resolve?.(undefined) : reject?.(error),
        ]);
      } as typeof nativeThen;
      const pending = gate(call);
      await new Promise<void>((done) => {
        Reflect.apply(nativeThen, pending, [
          (value: unknown) => (outcome = value, done()),
          (error: unknown) => (outcome = error, done()),
        ]);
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

  it("stops asking once the run is cancelled", async () => {
    const controller = new AbortController();
    const { gate, starts } = approvedGate(() => {
      controller.abort(new Error("cancelled"));
      return new Response("{}", { status: 503 });
    });
    await assertRejects(() => gate(call, controller.signal));
    assertEquals(starts.length, 1);
  });

  it("runs the call as before on a platform without this step", async () => {
    const { gate } = approvedGate(() =>
      Response.json({ detail: "Route not found: POST /input-requests/ir-1/start" }, { status: 404 })
    );
    assertEquals((await gate(call)).approved, true);
  });

  it("never starts a call that was denied", async () => {
    let started = false;
    const gate = createInputRequestApprovalGate({
      apiUrl: "http://api.test",
      authToken: "maker-token",
      runId: "run-1",
      fetch: (input) => {
        if (String(input).endsWith("/start")) started = true;
        return Promise.resolve(Response.json({
          input_request_id: "ir-1",
          status: "submitted",
          response: { values: { decision: "deny" }, actor: { type: "user", id: "carol" } },
        }));
      },
    });
    assertEquals((await gate(call)).outcome, "denied");
    assertEquals(started, false);
  });
});
