import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createApprovedCallStart } from "./approved-call-start.ts";

const START = {
  approvalIds: ["ir-rule", "ir-own"],
  attemptId: "0A1B2C3D-0000-4000-8000-000000000001",
};
/** As the platform stores and answers it. */
const ATTEMPT = START.attemptId.toLowerCase();
const confirm = () => Response.json({ attempt_id: ATTEMPT, input_request_ids: START.approvalIds });

/** An API that gives each start the next of `replies`, and the bodies it was sent. */
function platform(...replies: Array<() => Response | Promise<Response>>) {
  const sent: Array<{ url: string; method?: string; authorization: string | null; body: unknown }> =
    [];
  const start = createApprovedCallStart({
    apiUrl: "http://api.test/",
    authToken: "run-token",
    runId: "run 1",
    pollIntervalMs: 1,
    fetch: async (input, init) => {
      sent.push({
        url: String(input),
        method: init?.method,
        authorization: new Headers(init?.headers).get("Authorization"),
        body: JSON.parse(String(init?.body)),
      });
      return await replies.shift()!();
    },
  });
  return { sent, start: (signal = new AbortController().signal) => start(START, signal) };
}

describe("confirming the start of an approved call", () => {
  it("names every approval of the call in one question", async () => {
    const { sent, start } = platform(confirm);
    assertEquals(await start(), "confirmed");
    assertEquals(sent, [{
      url: "http://api.test/runs/run%201/approved-calls/start",
      method: "POST",
      authorization: "Bearer run-token",
      body: { attempt_id: ATTEMPT, input_request_ids: ["ir-rule", "ir-own"] },
    }]);
  });

  it("asks again as the same attempt when an answer is lost or the API is busy", async () => {
    const { sent, start } = platform(
      () => Promise.reject(new TypeError("connection reset")),
      () => new Response("busy", { status: 503 }),
      confirm,
    );
    assertEquals(await start(), "confirmed");
    assertEquals(sent.length, 3);
    assertEquals(sent[2], sent[0]);
  });

  it("says when another attempt started the call, and when the platform does not confirm starts", async () => {
    const started = platform(() =>
      Response.json({ code: "approval_already_started" }, { status: 409 })
    );
    assertEquals(await started.start(), "already_started");
    const without = platform(() =>
      Response.json({ detail: "Route not found: POST /runs/run-1/approved-calls/start" }, {
        status: 404,
      })
    );
    assertEquals(await without.start(), "unsupported");
  });

  it("rejects without asking again on any other answer", async () => {
    for (
      const answer of [
        () => Response.json({ detail: "The run has ended." }, { status: 409 }),
        () => Response.json({ detail: "Input request not found" }, { status: 404 }),
        () => Response.json({ detail: "Forbidden" }, { status: 403 }),
        () => Response.json({}),
        () => Response.json({ attempt_id: "another-attempt" }),
      ]
    ) {
      const { sent, start } = platform(answer);
      await assertRejects(() => start());
      assertEquals(sent.length, 1);
    }
  });

  it("stops asking once its signal aborts", async () => {
    const controller = new AbortController();
    const { sent, start } = platform(() => {
      controller.abort(new Error("cancelled"));
      return new Response("{}", { status: 503 });
    });
    await assertRejects(() => start(controller.signal));
    assertEquals(sent.length, 1);
  });
});
